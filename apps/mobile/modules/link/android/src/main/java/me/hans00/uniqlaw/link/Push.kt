package me.hans00.uniqlaw.link

import android.content.Context
import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

object Push {
  /** Firebase for the project the daemon named. The app is built without one. */
  @Synchronized fun init(ctx: Context, f: JSONObject): FirebaseMessaging {
    val o = FirebaseOptions.Builder().setProjectId(f.getString("projectId")).setApplicationId(f.getString("appId"))
      .setApiKey(f.getString("apiKey")).setGcmSenderId(f.getString("senderId")).build()
    val cur = FirebaseApp.getApps(ctx).find { it.name == FirebaseApp.DEFAULT_APP_NAME }
    if (cur != null && cur.options != o) cur.delete()
    if (cur == null || cur.options != o) FirebaseApp.initializeApp(ctx.applicationContext, o)
    return FirebaseMessaging.getInstance()
  }
}

/** A push says which instance has something for this phone; what it is comes from that instance. */
class PushService : FirebaseMessagingService() {
  override fun onCreate() {
    super.onCreate()
    try { Config.load(this)?.firebase?.let { Push.init(this, it) } } catch (e: Exception) { Log.w("UniQlawPush", "init: $e") }
  }

  // Both run on a background thread, with about 20 seconds to finish.
  override fun onMessageReceived(m: RemoteMessage) {
    val c = Config.load(this) ?: return
    val inst = c.instances.find { it.id == m.data["instance"] } ?: return
    try { Alerts.poll(this, c, inst) } catch (e: Exception) {
      Log.w("UniQlawPush", "alerts: $e")
      Alerts.tell(this, c, "push:${inst.id}", inst.name.ifEmpty { "UniQlaw" }, c.text("unreachable", "Something is waiting for you, but the server can't be reached from here."))
    }
  }

  override fun onNewToken(token: String) {
    val c = Config.load(this) ?: return
    for (i in c.instances.filter { it.push }) {
      try { Api.call(c, "${i.prefix}/api/phone", JSONObject().put("os", "android").put("name", c.name).put("pushToken", token), "PUT") }
      catch (e: Exception) { Log.w("UniQlawPush", "new token for ${i.id}: $e") }
    }
  }
}
