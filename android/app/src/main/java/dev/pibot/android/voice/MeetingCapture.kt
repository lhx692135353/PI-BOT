package dev.pibot.android.voice

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.WebSocket
import okio.ByteString.Companion.toByteString
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/** Phone microphone as 16 kHz PCM. Computers add system audio on their own side. */
object MeetingCapture {
    @Volatile var active: Boolean = false
        private set
    private val client = OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).build()
    private var socket: WebSocket? = null
    private var recorder: AudioRecord? = null
    private val running = AtomicBoolean(false)

    @Synchronized
    fun start(url: String) {
        stop()
        val ws = client.newWebSocket(Request.Builder().url(url).build(), object : okhttp3.WebSocketListener() {})
        socket = ws
        val min = AudioRecord.getMinBufferSize(16_000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (min <= 0) { ws.close(1000, null); error("这台设备无法录音") }
        val record = try {
            AudioRecord(MediaRecorder.AudioSource.MIC, 16_000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, 3200))
        } catch (_: SecurityException) {
            ws.close(1000, null)
            error("需要麦克风权限才能开会")
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) { record.release(); ws.close(1000, null); error("无法打开麦克风") }
        recorder = record
        running.set(true)
        active = true
        try {
            record.startRecording()
        } catch (_: SecurityException) {
            record.release()
            recorder = null
            running.set(false)
            active = false
            ws.close(1000, null)
            error("需要麦克风权限才能开会")
        }
        thread(name = "pibot-meeting", isDaemon = true) {
            val buffer = ByteArray(3200)
            while (running.get()) {
                val read = record.read(buffer, 0, buffer.size)
                if (read > 0) ws.send(buffer.toByteString(0, read))
            }
        }
    }

    @Synchronized
    fun stop() {
        running.set(false)
        active = false
        socket?.send("""{"type":"stop"}""")
        socket?.close(1000, null)
        socket = null
        val record = recorder
        recorder = null
        if (record != null) {
            runCatching { record.stop() }
            record.release()
        }
    }
}
