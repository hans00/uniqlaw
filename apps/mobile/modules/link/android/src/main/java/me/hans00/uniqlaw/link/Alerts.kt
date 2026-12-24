package me.hans00.uniqlaw.link

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class HttpError(val status: Int, message: String) : Exception(message)

/** Calls to the server with the phone's token. Redirects are not followed: the token goes to the paired address only. */
object Api {
  fun open(c: Config, path: String, method: String = "GET"): HttpURLConnection =
    (URL(c.base + path).openConnection() as HttpURLConnection).apply {
      requestMethod = method
      instanceFollowRedirects = false
      connectTimeout = 15_000
      readTimeout = 20_000
      setRequestProperty("Authorization", "Bearer ${c.token}")
    }

  fun call(c: Config, path: String, body: JSONObject? = null, method: String = if (body == null) "GET" else "POST"): JSONObject {
    val h = open(c, path, method)
    try {
      if (body != null) {
        h.doOutput = true
        h.setRequestProperty("Content-Type", "application/json")
        h.outputStream.use { it.write(body.toString().toByteArray()) }
      }
      val status = h.responseCode
      val text = (if (status < 400) h.inputStream else h.errorStream)?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
      val json = try { JSONObject(text) } catch (_: Exception) { JSONObject() }
      if (status != 200) throw HttpError(status, json.optString("error", "HTTP $status"))
      return json
    } finally { h.disconnect() }
  }
}

/** Alerts of the daemon (docs §22) as notifications. */
object Alerts {
  const val CHOICES = "choices"
  const val MESSAGES = "messages"
  const val LINK = "link"
  const val ID = 1
  /** What the app shows right now ("<instance>\n<session>"): nothing about it needs a notification. */
  @Volatile var viewing: String? = null

  fun choiceTag(instance: String, choice: String) = "c:$instance:$choice"
  fun chatTag(instance: String, session: String) = "m:$instance:$session"

  fun channels(ctx: Context, c: Config?) {
    val m = ctx.getSystemService(NotificationManager::class.java)
    m.createNotificationChannels(listOf(
      NotificationChannel(CHOICES, c?.text("choices", "") .orEmpty().ifEmpty { "Questions" }, NotificationManager.IMPORTANCE_HIGH),
      NotificationChannel(MESSAGES, c?.text("messages", "").orEmpty().ifEmpty { "Messages" }, NotificationManager.IMPORTANCE_HIGH),
      NotificationChannel(LINK, c?.text("link", "").orEmpty().ifEmpty { "Connection" }, NotificationManager.IMPORTANCE_MIN).apply { setShowBadge(false) },
    ))
  }

  /** Asks an instance what this phone has not shown yet. */
  @Synchronized fun poll(ctx: Context, c: Config, inst: Instance) {
    val alerts = Api.call(c, "${inst.prefix}/api/alerts").getJSONArray("alerts")
    val open = HashSet<String>()
    for (i in 0 until alerts.length()) {
      val a = alerts.getJSONObject(i)
      if (a.optString("kind") == "choice") open.add(choiceTag(inst.id, a.getString("choice")))
      handle(ctx, c, inst, a)
    }
    // Questions answered elsewhere while this phone was away.
    val m = ctx.getSystemService(NotificationManager::class.java)
    for (n in m.activeNotifications) if (n.tag?.startsWith("c:${inst.id}:") == true && n.tag !in open) m.cancel(n.tag, n.id)
  }

  @Synchronized fun handle(ctx: Context, c: Config, inst: Instance, a: JSONObject) {
    val at = a.getLong("at")
    val kind = a.optString("kind")
    if (kind == "done") { cancel(ctx, choiceTag(inst.id, a.optString("choice"))); return }
    val p = Config.prefs(ctx)
    val seen = "seen:${inst.id}"
    if (at <= p.getLong(seen, 0)) return
    p.edit().putLong(seen, at).apply()
    val session = a.optString("channelKey")
    if (viewing == "${inst.id}\n$session" || (kind == "choice" && viewing == "${inst.id}\n*")) return
    show(ctx, c, inst, a, kind == "choice", session)
  }

  private fun show(ctx: Context, c: Config, inst: Instance, a: JSONObject, choice: Boolean, session: String) {
    if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
    channels(ctx, c)
    val tag = if (choice) choiceTag(inst.id, a.getString("choice")) else chatTag(inst.id, session)
    val uri = Uri.Builder().scheme("uniqlaw").authority("chat").appendQueryParameter("instance", inst.id).appendQueryParameter("session", session).build()
    val tap = PendingIntent.getActivity(ctx, tag.hashCode(), Intent(Intent.ACTION_VIEW, uri).setPackage(ctx.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val chan = if (choice) CHOICES else MESSAGES
    val hidden = NotificationCompat.Builder(ctx, chan).setSmallIcon(R.drawable.uq_notify)
      .setContentTitle(c.text(if (choice) "hiddenChoice" else "hiddenMessage", if (choice) "An agent asks something" else "New message")).build()
    val b = NotificationCompat.Builder(ctx, chan)
      .setSmallIcon(R.drawable.uq_notify)
      .setContentTitle(a.optString("title"))
      .setContentText(a.optString("text").replace('\n', ' '))
      .setStyle(NotificationCompat.BigTextStyle().bigText(a.optString("text")))
      .setContentIntent(tap).setAutoCancel(true)
      .setCategory(if (choice) NotificationCompat.CATEGORY_REMINDER else NotificationCompat.CATEGORY_MESSAGE)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(hidden)
    if (c.instances.size > 1) b.setSubText(inst.name)
    val expires = a.optLong("expiresAt", 0)
    if (expires > 0) b.setTimeoutAfter(maxOf(1000L, expires - System.currentTimeMillis()))
    // Answer from the notification, once the phone is unlocked. Older versions can't ask for that: open the app there.
    val options = a.optJSONArray("options")
    if (choice && options != null && options.length() in 1..3 && Build.VERSION.SDK_INT >= 31) {
      for (i in 0 until options.length()) {
        val answer = Intent(ctx, AnswerReceiver::class.java).setData(Uri.parse("uq:${Uri.encode(tag)}/$i"))
          .putExtra("instance", inst.id).putExtra("choice", a.getString("choice")).putExtra("index", i).putExtra("tag", tag)
        val pi = PendingIntent.getBroadcast(ctx, 0, answer, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        b.addAction(NotificationCompat.Action.Builder(0, options.getString(i), pi).setAuthenticationRequired(true).build())
      }
    }
    NotificationManagerCompat.from(ctx).notify(tag, ID, b.build())
  }

  fun cancel(ctx: Context, tag: String) = NotificationManagerCompat.from(ctx).cancel(tag, ID)

  /** Says something about this phone itself ("signed out", "that answer didn't get through"). */
  fun tell(ctx: Context, c: Config?, tag: String, title: String, text: String) {
    if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
    channels(ctx, c)
    val open = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
    val b = NotificationCompat.Builder(ctx, CHOICES).setSmallIcon(R.drawable.uq_notify).setContentTitle(title).setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text)).setAutoCancel(true)
    if (open != null) b.setContentIntent(PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_IMMUTABLE))
    NotificationManagerCompat.from(ctx).notify(tag, ID, b.build())
  }
}
