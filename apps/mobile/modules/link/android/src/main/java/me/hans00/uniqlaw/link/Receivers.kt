package me.hans00.uniqlaw.link

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject

/** After a boot or an update of the app, and every now and then. */
class StartReceiver : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) = LinkService.apply(ctx)
}

/** A button of a question's notification. */
class AnswerReceiver : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    val c = Config.load(ctx) ?: return
    val inst = c.instances.find { it.id == intent.getStringExtra("instance") } ?: return
    val tag = intent.getStringExtra("tag") ?: return
    val done = goAsync()
    Thread {
      try {
        Api.call(c, "${inst.prefix}/api/console/choice", JSONObject().put("id", intent.getStringExtra("choice")).put("index", intent.getIntExtra("index", -1)))
        Alerts.cancel(ctx, tag)
      } catch (e: Exception) {
        // 404: answered elsewhere or too late, so the question goes; else it stays, to try again.
        if (e is HttpError && e.status == 404) Alerts.cancel(ctx, tag)
        Alerts.tell(ctx, c, "answer", c.text("notAnswered", "Your answer didn't get through"), e.message ?: e.toString())
      } finally { done.finish() }
    }.start()
  }
}
