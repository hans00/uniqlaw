package me.hans00.uniqlaw.link

import android.app.AlarmManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.HttpURLConnection

/** The phone's own connection (docs §22), for instances without push: reads their alert stream and notifies. */
class LinkService : Service() {
  private val lock = Object()
  @Volatile private var stopped = false
  @Volatile private var conn: HttpURLConnection? = null
  private var thread: Thread? = null
  private var poked = false
  private var network: Network? = null
  private lateinit var wake: PowerManager.WakeLock

  private val onNetwork = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(n: Network) {
      // Another network: the old connection is dead, though it may take minutes to show.
      if (network != null && network != n) conn?.let { c -> Thread { c.disconnect() }.start() }
      network = n
      poke()
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "uniqlaw:link").apply { setReferenceCounted(false) }
    getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(onNetwork)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val c = Config.load(this)
    val foreground = foreground(c)
    if (!foreground || c == null || c.direct.isEmpty()) { stopSelf(); return START_NOT_STICKY }
    if (intent?.action == RESTART) conn?.let { h -> Thread { h.disconnect() }.start() }
    if (thread == null) thread = Thread({ run() }, "uniqlaw-link").apply { start() }
    poke()
    return START_STICKY
  }

  private fun foreground(c: Config?): Boolean {
    Alerts.channels(this, c)
    val open = packageManager.getLaunchIntentForPackage(packageName)
    val n = NotificationCompat.Builder(this, Alerts.LINK).setSmallIcon(R.drawable.uq_notify).setOngoing(true).setShowWhen(false)
      .setContentTitle(c?.text("linkNote", "").orEmpty().ifEmpty { "Connected, to notify you" })
      .apply { if (open != null) setContentIntent(PendingIntent.getActivity(this@LinkService, 0, open, PendingIntent.FLAG_IMMUTABLE)) }.build()
    return try {
      ServiceCompat.startForeground(this, 2, n, if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0)
      true
    } catch (e: Exception) { Log.w(TAG, "can't run in the background: $e"); false }
  }

  override fun onDestroy() {
    stopped = true
    getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(onNetwork)
    conn?.let { c -> Thread { c.disconnect() }.start() }
    poke()
    if (wake.isHeld) wake.release()
    super.onDestroy()
  }

  private fun poke() = synchronized(lock) { poked = true; lock.notifyAll() }

  private fun run() {
    var fails = 0
    while (!stopped) {
      val c = Config.load(this)
      if (c == null || c.direct.isEmpty()) { stopSelf(); return }
      // Awake while connecting; once connected, incoming data wakes the phone.
      wake.acquire(60_000)
      synchronized(lock) { poked = false }
      try {
        listen(c) { fails = 0 }
      } catch (e: HttpError) {
        Log.w(TAG, "refused: ${e.status} ${e.message}")
        if (e.status == 401) {
          Alerts.tell(this, c, "signed-out", c.text("signedOut", "Signed out"), c.text("signedOutText", "This phone was removed on the server. Open the app to pair it again."))
          stopSelf()
          return
        }
      } catch (e: Exception) { if (!stopped) Log.i(TAG, "connection ended: $e") }
      conn = null
      if (stopped) return
      val wait = minOf(300_000L, 2_000L shl minOf(fails++, 8))
      synchronized(lock) { if (!poked) { if (wait > 30_000 && wake.isHeld) wake.release(); lock.wait(wait) } }
    }
  }

  private fun listen(c: Config, live: () -> Unit) {
    val byId = c.direct.associateBy { it.id }
    val path = if (c.hub) "/api/hub/events?only=alert&ids=${byId.keys.joinToString(",")}" else "/api/events?only=alert"
    val h = Api.open(c, path)
    // The server pings every 4 minutes: silence for two of them means the connection is gone.
    h.readTimeout = 9 * 60_000
    h.setRequestProperty("Accept", "text/event-stream")
    conn = h
    try {
      if (h.responseCode != 200) throw HttpError(h.responseCode, "HTTP ${h.responseCode}")
      var type = ""
      h.inputStream.bufferedReader().use { r ->
        while (!stopped) {
          val line = r.readLine() ?: break
          when {
            line.startsWith("event: ") -> type = line.substring(7)
            line.startsWith("data: ") -> {
              wake.acquire(30_000)
              val d = JSONObject(line.substring(6))
              val inst = if (c.hub) byId[d.optString("instance")] else c.direct.first()
              when (type) {
                "hello" -> { live(); if (!c.hub) Alerts.poll(this, c, inst!!) }
                // The hub reached an instance (again): what was missed meanwhile.
                "link" -> if (inst != null && d.optBoolean("live")) try { Alerts.poll(this, c, inst) } catch (e: Exception) { Log.w(TAG, "alerts of ${inst.id}: $e") }
                "alert" -> if (inst != null) Alerts.handle(this, c, inst, d)
              }
            }
          }
        }
      }
    } finally { h.disconnect() }
  }

  companion object {
    private const val TAG = "UniQlawLink"
    private const val RESTART = "restart"

    /** Starts, restarts or stops the service, as the settings now say. `anew`: they changed. */
    fun apply(ctx: Context, anew: Boolean = false) {
      val want = Config.load(ctx)?.direct?.isNotEmpty() == true
      val i = Intent(ctx, LinkService::class.java)
      schedule(ctx, want)
      if (!want) { ctx.stopService(i); return }
      if (anew) i.action = RESTART
      try { ContextCompat.startForegroundService(ctx, i) }
      catch (e: Exception) { Log.w(TAG, "not allowed to start in the background now: $e") }
    }

    /** Every 15 minutes or so: brings a killed service back, and has a waiting one try again (a sleeping phone's
     *  clock doesn't run its timers). */
    private fun schedule(ctx: Context, on: Boolean) {
      val am = ctx.getSystemService(AlarmManager::class.java)
      val pi = PendingIntent.getBroadcast(ctx, 0, Intent(ctx, StartReceiver::class.java).setAction("check"), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      if (!on) { am.cancel(pi); return }
      val every = AlarmManager.INTERVAL_FIFTEEN_MINUTES
      am.setInexactRepeating(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + every, every, pi)
    }
  }
}
