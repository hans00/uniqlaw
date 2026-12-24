package me.hans00.uniqlaw.link

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class LinkModule : Module() {
  private val ctx: Context get() = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("UniqlawLink")

    /** The server, its token and instances for the background parts (Config.kt); null: signed out. */
    AsyncFunction("configure") { json: String? ->
      val before = Config.load(ctx)?.json?.toString()
      if (json == null) { Config.save(ctx, null); Alerts.viewing = null; ctx.getSystemService(android.app.NotificationManager::class.java).cancelAll() }
      else if (JSONObject(json).toString() != before) Config.save(ctx, json)
      LinkService.apply(ctx, json != null && before != null && JSONObject(json).toString() != before)
    }

    AsyncFunction("pushToken") { firebase: String, promise: Promise ->
      val m = Push.init(ctx, JSONObject(firebase))
      m.isAutoInitEnabled = true
      m.token.addOnCompleteListener { t ->
        if (t.isSuccessful) promise.resolve(t.result) else promise.reject("ERR_PUSH", t.exception?.message ?: "no push token", t.exception)
      }
    }

    /** What is on screen: "<instance>\n<session>" ("*": the list of questions), or null. Its notifications go. */
    Function("viewing") { what: String? ->
      Alerts.viewing = what
      if (what != null) { val (i, s) = what.split("\n", limit = 2); if (s != "*") Alerts.cancel(ctx, Alerts.chatTag(i, s)) }
    }

    /** Whether Android lets the app keep its connection while the phone sleeps. */
    Function("batteryExempt") { ctx.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(ctx.packageName) }
    Function("askBatteryExempt") {
      ctx.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
  }
}
