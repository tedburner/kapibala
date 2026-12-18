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
 * 使上层客户端能够可靠区分 DNS/网络不可达与 TLS 证书异常，绝不解析错误文案。
 */
class WssModule : Module() {
  private val sockets = ConcurrentHashMap<String, WebSocket>()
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
      val scopedClient = client.newBuilder()
        .connectTimeout(timeoutMs.toLong().coerceIn(500L, 30_000L), TimeUnit.MILLISECONDS)
        .build()
      val request = Request.Builder().url(url).build()
      val ws = scopedClient.newWebSocket(request, object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          emit(id, "open", "", "")
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          emit(id, "text", text, "")
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          val encoded = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
          emit(id, "binary", encoded, "")
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          sockets.remove(id, webSocket)
          emit(id, "close", "", "transport_closed")
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          sockets.remove(id, webSocket)
          emit(id, "error", "", classifyFailure(t))
        }
      })
      sockets.put(id, ws)?.close(1000, "REPLACED")
    }

    Function("sendText") { id: String, text: String ->
      val ws = sockets[id] ?: throw IllegalStateException("SOCKET_CLOSED")
      ws.send(text)
    }

    Function("sendBinary") { id: String, base64Payload: String ->
      val ws = sockets[id] ?: throw IllegalStateException("SOCKET_CLOSED")
      val raw = Base64.decode(base64Payload, Base64.DEFAULT)
      ws.send(raw.toByteString())
    }

    Function("close") { id: String ->
      sockets.remove(id)?.cancel()
    }

    OnDestroy {
      for (ws in sockets.values) ws.close(1000, "MODULE_DESTROYED")
      sockets.clear()
    }
  }

  private fun emit(id: String, kind: String, data: String, errorCode: String) {
    runCatching {
      sendEvent("event", mapOf("id" to id, "kind" to kind, "data" to data, "errorCode" to errorCode))
    }
  }

  private fun classifyFailure(error: Throwable): String {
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
