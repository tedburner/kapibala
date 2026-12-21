package app.kapibala.wss

import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.URI
import java.net.UnknownHostException
import java.security.cert.CertificateException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLException
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/**
 * Android 原生 WSS 传输模块：严格使用系统默认 TLS 校验，输出白名单结构化错误码，
 * 使上层客户端能够可靠区分 DNS/网络不可达、代理 502/503 主机离线与 TLS 证书异常，绝不解析错误文案。
 */
class WssModule : Module() {
  private class Entry(val terminated: AtomicBoolean = AtomicBoolean(false)) {
    @Volatile var ws: WebSocket? = null
  }

  private val entries = ConcurrentHashMap<String, Entry>()
  private val client = OkHttpClient.Builder()
    .connectTimeout(10, TimeUnit.SECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .build()

  override fun definition() = ModuleDefinition {
    Name("KapibalaWss")
    Events("event")

    Function("open") { id: String, url: String, timeoutMs: Int ->
      val parsed = runCatching { URI(url) }.getOrNull()
      require(
        parsed != null &&
          parsed.scheme == "wss" &&
          !parsed.host.isNullOrEmpty() &&
          parsed.rawUserInfo == null
      ) { "Only wss:// without userinfo is permitted" }
      val entry = Entry()
      entries.put(id, entry)?.let { prev ->
        prev.terminated.set(true)
        prev.ws?.cancel()
      }
      val scopedClient = client.newBuilder()
        .connectTimeout(timeoutMs.toLong().coerceIn(500L, 30_000L), TimeUnit.MILLISECONDS)
        .build()
      val request = Request.Builder().url(url).build()
      val opened = AtomicBoolean(false)
      val ws = scopedClient.newWebSocket(request, object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          if (entry.terminated.get()) {
            webSocket.cancel()
            return
          }
          opened.set(true)
          emit(id, "open", "", "")
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          if (!entry.terminated.get()) emit(id, "text", text, "")
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          if (entry.terminated.get()) return
          val encoded = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
          emit(id, "binary", encoded, "")
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          webSocket.close(1000, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          entry.terminated.set(true)
          entries.remove(id, entry)
          emit(id, "close", "", "transport_closed")
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          entry.terminated.set(true)
          entries.remove(id, entry)
          emit(id, "error", "", classifyFailure(t, opened.get(), response))
        }
      })
      entry.ws = ws
      if (entry.terminated.get()) {
        entries.remove(id, entry)
        ws.cancel()
      }
    }

    Function("sendText") { id: String, text: String ->
      val entry = entries[id] ?: return@Function
      if (!entry.terminated.get()) entry.ws?.send(text)
    }

    Function("sendBinary") { id: String, base64Payload: String ->
      val entry = entries[id] ?: return@Function
      if (entry.terminated.get()) return@Function
      val raw = runCatching { Base64.decode(base64Payload, Base64.DEFAULT) }.getOrNull()
      if (raw == null) {
        entry.terminated.set(true)
        entries.remove(id, entry)
        entry.ws?.cancel()
        emit(id, "error", "", "transport_closed")
        return@Function
      }
      entry.ws?.send(raw.toByteString())
    }

    Function("close") { id: String ->
      entries.remove(id)?.let { entry ->
        entry.terminated.set(true)
        entry.ws?.cancel()
      }
    }

    OnDestroy {
      for (entry in entries.values) {
        entry.terminated.set(true)
        entry.ws?.close(1000, "MODULE_DESTROYED")
      }
      entries.clear()
    }
  }

  private fun emit(id: String, kind: String, data: String, errorCode: String) {
    runCatching {
      sendEvent("event", mapOf("id" to id, "kind" to kind, "data" to data, "errorCode" to errorCode))
    }
  }

  private fun classifyFailure(error: Throwable, opened: Boolean, response: Response?): String {
    if (opened) return "transport_closed"
    if (response != null && (response.code == 502 || response.code == 503 || response.code == 504)) {
      return "host_offline"
    }
    var cursor: Throwable? = error
    while (cursor != null) {
      when (cursor) {
        is SSLException, is CertificateException -> return "tls_error"
        is UnknownHostException -> return "dns_failed"
        is SocketTimeoutException -> return "dial_timeout"
        is ConnectException, is NoRouteToHostException -> return "network_unreachable"
      }
      cursor = cursor.cause
    }
    return "wss_handshake_unknown"
  }
}
