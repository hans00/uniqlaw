package me.hans00.uniqlaw.link

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** One UniQlaw instance the phone is signed in to: directly (prefix ""), or through a hub (prefix "/i/<id>"). */
class Instance(val id: String, val name: String, val prefix: String, val push: Boolean)

/** What the background parts need, written by the app (LinkModule.configure). It holds the device token, so it is
 *  kept encrypted with a key of the Android Keystore. */
class Config(val json: JSONObject) {
  val base: String = json.getString("base")
  val token: String = json.getString("token")
  val hub: Boolean = json.optBoolean("hub")
  val name: String = json.optString("name", "Phone")
  /** The Firebase project pushes come from, if any. */
  val firebase: JSONObject? = json.optJSONObject("firebase")
  val instances: List<Instance> = json.getJSONArray("instances").let { a ->
    (0 until a.length()).map { i -> a.getJSONObject(i).let { Instance(it.getString("id"), it.optString("name"), it.optString("prefix"), it.optBoolean("push")) } }
  }
  val direct: List<Instance> get() = instances.filter { !it.push }

  /** A text of the app in its language (the app sends them along). */
  fun text(key: String, fallback: String): String = json.optJSONObject("texts")?.optString(key)?.takeIf { it.isNotEmpty() } ?: fallback

  companion object {
    private const val TAG = "UniQlawLink"
    private const val ALIAS = "uniqlaw.link"
    private const val PREFS = "uniqlaw.link"

    fun prefs(ctx: Context) = ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)!!

    private fun key(): SecretKey {
      val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
      return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
        init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
          .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
      }.generateKey()
    }

    @Synchronized fun save(ctx: Context, json: String?) {
      val e = prefs(ctx).edit()
      if (json == null) { e.clear().commit(); return }
      val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
      val out = c.iv + c.doFinal(json.toByteArray())
      e.putString("config", Base64.encodeToString(out, Base64.NO_WRAP)).commit()
    }

    @Synchronized fun load(ctx: Context): Config? {
      val raw = prefs(ctx).getString("config", null) ?: return null
      return try {
        val b = Base64.decode(raw, Base64.NO_WRAP)
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, b, 0, 12)) }
        Config(JSONObject(String(c.doFinal(b, 12, b.size - 12))))
      } catch (e: Exception) {
        // The key is gone (a restored backup, say): the app writes it anew when it is opened.
        Log.w(TAG, "link settings unreadable: $e")
        null
      }
    }
  }
}
