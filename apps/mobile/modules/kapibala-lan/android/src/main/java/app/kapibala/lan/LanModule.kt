package app.kapibala.lan

import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.net.URI
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicReference
import org.java_websocket.client.WebSocketClient
import org.java_websocket.drafts.Draft_6455
import org.java_websocket.handshake.ServerHandshake

/** 仅服务于前台的一条局域网 Noise 连接。原生层不接收任意 URL，不修改应用全局明文策略。 */
class LanModule : Module() {
  private val active = AtomicReference<LanSocket?>()

  override fun definition() = ModuleDefinition {
    Name("KapibalaLan")
    Events("frame")
    Function("open") { id: String, host: String, port: Int ->
      val octets = host.split('.').map { part ->
        require(part.matches(Regex("0|[1-9][0-9]{0,2}")))
        part.toInt().also { require(it in 0..255) }
      }
      require(octets.size == 4 && port in 1..65535)
      require(octets[0] == 10 ||
        (octets[0] == 172 && octets[1] in 16..31) ||
        (octets[0] == 192 && octets[1] == 168))
      val socket = LanSocket(id, URI("ws://$host:$port/kapibala"))
      active.getAndSet(socket)?.close()
      socket.connect()
    }
    Function("send") { id: String, payload: String ->
      val socket = active.get()
      require(socket != null && socket.id == id && socket.isOpen)
      socket.send(Base64.decode(payload, Base64.URL_SAFE or Base64.NO_WRAP))
    }
    Function("close") { id: String ->
      val socket = active.get()
      if (socket != null && socket.id == id && active.compareAndSet(socket, null)) socket.close()
    }
    OnDestroy { active.getAndSet(null)?.close() }
  }

  /** 握手与记录都是有界二进制帧，晚到的旧连接不能操作替代它的连接。 */
  private inner class LanSocket(val id: String, uri: URI) :
    WebSocketClient(uri, Draft_6455(emptyList(), 1024 * 1024), null, 10000) {
    private fun emit(kind: String, data: String = "") {
      if (active.get() !== this) return
      // 模块销毁可能与网络回调同时发生；桥接失效后不再保留无消费者的连接。
      runCatching { sendEvent("frame", mapOf("id" to id, "kind" to kind, "data" to data)) }
        .onFailure { if (active.compareAndSet(this, null)) close() }
    }

    override fun onOpen(handshake: ServerHandshake) {
      if (active.get() === this) emit("open") else close()
    }

    override fun onMessage(text: String) { close(1003) }

    override fun onMessage(buffer: ByteBuffer) {
      val bytes = ByteArray(buffer.remaining())
      buffer.get(bytes)
      emit("message", Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING))
    }

    override fun onClose(code: Int, reason: String, remote: Boolean) {
      emit("close")
      active.compareAndSet(this, null)
    }

    override fun onError(error: Exception) { emit("error") }
  }
}
