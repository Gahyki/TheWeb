package com.gahyki.theweb.site

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.nio.file.Path
import java.security.KeyStore
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory

/** A throwaway certificate made with the JDK's keytool, and a client that trusts it. */
class TestTls private constructor(val server: SSLContext, val client: SSLSocketFactory, private val certificate: java.security.cert.Certificate) {
    /** Writes a PKCS12 trust store holding only this certificate, for a process the test starts. */
    fun exportTrust(path: Path, password: String) {
        val store = KeyStore.getInstance("PKCS12").apply {
            load(null, null)
            setCertificateEntry("stub", certificate)
        }
        Files.newOutputStream(path).use { store.store(it, password.toCharArray()) }
    }

    companion object {
        private const val PASS = "throwaway-test-store"
        private val dir: Path by lazy { Files.createTempDirectory("smtp-stub-tls-").also { it.toFile().deleteOnExit() } }

        /** For the stub's own address. */
        val loopback: TestTls by lazy { make("ip:127.0.0.1,dns:localhost", "loopback") }

        /** Trusted, but for another name than the stub's. */
        val otherName: TestTls by lazy { make("dns:mail.other.example", "other") }

        private fun make(san: String, name: String): TestTls {
            val store = dir.resolve("$name.p12")
            val keytool = Path.of(System.getProperty("java.home"), "bin", "keytool").toString()
            val process = ProcessBuilder(
                keytool, "-genkeypair", "-alias", "stub", "-keyalg", "RSA", "-keysize", "2048", "-dname", "CN=stub",
                "-ext", "SAN=$san", "-validity", "2", "-keystore", store.toString(), "-storetype", "PKCS12",
                "-storepass", PASS, "-keypass", PASS,
            ).redirectErrorStream(true).start()
            val output = process.inputStream.readAllBytes().toString(Charsets.UTF_8)
            check(process.waitFor(60, TimeUnit.SECONDS) && process.exitValue() == 0) { "keytool failed: $output" }
            val keys = KeyStore.getInstance("PKCS12").apply { Files.newInputStream(store).use { load(it, PASS.toCharArray()) } }
            val server = SSLContext.getInstance("TLS").apply {
                init(KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(keys, PASS.toCharArray()) }.keyManagers, null, null)
            }
            val trusted = KeyStore.getInstance("PKCS12").apply {
                load(null, null)
                setCertificateEntry("stub", keys.getCertificate("stub"))
            }
            val client = SSLContext.getInstance("TLS").apply {
                init(null, TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(trusted) }.trustManagers, null)
            }
            return TestTls(server, client.socketFactory, keys.getCertificate("stub"))
        }
    }
}

/**
 * A small SMTP server on 127.0.0.1 that records what it is sent. With `login`, mail is taken only
 * after that AUTH PLAIN or LOGIN.
 */
class SmtpStub(private val mode: Mode, private val tls: TestTls? = TestTls.loopback, private val login: Pair<String, String>? = null) : AutoCloseable {
    enum class Mode {
        /** Offers STARTTLS, and takes AUTH and mail only once the connection is secure. */
        STARTTLS,

        /** Never offers STARTTLS. */
        PLAIN,

        /** TLS from the first byte, as on port 465. */
        IMPLICIT_TLS,

        /** Accepts the connection and never says a word. */
        SILENT,

        /** Sends its greeting one byte at a time, slowly, and never finishes it. */
        TRICKLE,
    }

    data class Received(val from: String, val to: List<String>, val data: String)

    private val server: ServerSocket = if (mode == Mode.IMPLICIT_TLS) {
        tls!!.server.serverSocketFactory.createServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    } else {
        ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    }
    private val open = CopyOnWriteArrayList<Socket>()
    val port: Int get() = server.localPort
    val received = CopyOnWriteArrayList<Received>()
    val commands = CopyOnWriteArrayList<String>()
    val logins = CopyOnWriteArrayList<Pair<String, String>>()

    /** TLS handshakes and connections that failed, for a test's message. */
    val failures = CopyOnWriteArrayList<String>()

    init {
        Thread.ofPlatform().daemon().name("smtp-stub").start {
            while (!server.isClosed) {
                val socket = try {
                    server.accept()
                } catch (_: Exception) {
                    break
                }
                open.add(socket)
                Thread.ofPlatform().daemon().start {
                    runCatching { serve(socket) }.onFailure { failures.add("Connection failed: ${it.message}") }
                    runCatching { socket.close() }
                }
            }
        }
    }

    private class Lines(var input: InputStream, var output: OutputStream) {
        fun line(): String? {
            val out = ByteArrayOutputStream()
            while (true) {
                val b = input.read()
                if (b < 0) return if (out.size() == 0) null else out.toString(Charsets.ISO_8859_1)
                out.write(b)
                val bytes = out.toByteArray()
                if (bytes.size >= 2 && bytes[bytes.size - 2] == '\r'.code.toByte() && b == '\n'.code) return out.toString(Charsets.ISO_8859_1)
            }
        }

        fun say(text: String) {
            output.write("$text\r\n".toByteArray(Charsets.ISO_8859_1))
            output.flush()
        }
    }

    private fun serve(connection: Socket) {
        var socket = connection
        if (mode == Mode.SILENT) {
            socket.getInputStream().readAllBytes()
            return
        }
        if (mode == Mode.TRICKLE) {
            while (true) {
                socket.getOutputStream().apply { write('2'.code); flush() }
                Thread.sleep(300)
            }
        }
        val io = Lines(socket.getInputStream(), socket.getOutputStream())
        var secure = mode == Mode.IMPLICIT_TLS
        var authed = login == null
        io.say("220 stub ESMTP")
        var from = ""
        val to = ArrayList<String>()
        while (true) {
            val raw = io.line() ?: return
            val line = raw.removeSuffix("\r\n")
            // An AUTH line can carry the credentials, so only its mechanism is kept.
            commands.add(if (line.startsWith("AUTH", true)) "AUTH " + line.split(' ').getOrElse(1) { "" } else line)
            val verb = line.substringBefore(' ').uppercase()
            if (mode == Mode.STARTTLS && !secure && verb in setOf("AUTH", "MAIL", "RCPT", "DATA")) {
                io.say("530 Must issue a STARTTLS command first")
                continue
            }
            if (!authed && verb in setOf("MAIL", "RCPT", "DATA")) {
                io.say("530 Authentication required")
                continue
            }
            when (verb) {
                "EHLO", "HELO" -> {
                    io.say("250-stub")
                    if (mode == Mode.STARTTLS && !secure) io.say("250-STARTTLS")
                    io.say("250 AUTH PLAIN LOGIN")
                }
                "STARTTLS" -> {
                    io.say("220 Go ahead")
                    val wrapped = tls!!.server.socketFactory.createSocket(socket, "127.0.0.1", socket.port, true) as SSLSocket
                    wrapped.useClientMode = false
                    try {
                        wrapped.startHandshake()
                    } catch (error: Exception) {
                        failures.add("TLS handshake failed: ${error.message}")
                        return
                    }
                    socket = wrapped
                    io.input = wrapped.inputStream
                    io.output = wrapped.outputStream
                    secure = true
                }
                "AUTH" -> {
                    val parts = line.split(' ')
                    when (parts.getOrNull(1)?.uppercase()) {
                        "PLAIN" -> {
                            val initial = parts.getOrNull(2) ?: run {
                                io.say("334 ")
                                io.line()!!.trim()
                            }
                            val fields = String(Base64.getDecoder().decode(initial)).split('\u0000')
                            logins.add(fields[1] to fields[2])
                            authed = authed || login == fields[1] to fields[2]
                        }
                        "LOGIN" -> {
                            val user = parts.getOrNull(2) ?: run {
                                io.say("334 VXNlcm5hbWU6")
                                io.line()!!.trim()
                            }
                            io.say("334 UGFzc3dvcmQ6")
                            val password = io.line()!!.trim()
                            val given = String(Base64.getDecoder().decode(user)) to String(Base64.getDecoder().decode(password))
                            logins.add(given)
                            authed = authed || login == given
                        }
                        else -> {
                            io.say("504 Unrecognized authentication type")
                            continue
                        }
                    }
                    io.say(if (authed) "235 Authenticated" else "535 5.7.8 Authentication failed")
                }
                "MAIL" -> {
                    from = line.substringAfter('<').substringBefore('>')
                    to.clear()
                    io.say("250 OK")
                }
                "RCPT" -> {
                    to.add(line.substringAfter('<').substringBefore('>'))
                    io.say("250 OK")
                }
                "DATA" -> {
                    io.say("354 End data with <CR><LF>.<CR><LF>")
                    val data = StringBuilder()
                    while (true) {
                        val next = io.line() ?: return
                        if (next == ".\r\n") break
                        data.append(next)
                    }
                    received.add(Received(from, to.toList(), data.toString()))
                    io.say("250 OK queued")
                }
                "RSET", "NOOP" -> io.say("250 OK")
                "QUIT" -> {
                    io.say("221 Bye")
                    return
                }
                else -> io.say("502 Command not implemented")
            }
        }
    }

    override fun close() {
        server.close()
        for (socket in open) runCatching { socket.close() }
    }
}
