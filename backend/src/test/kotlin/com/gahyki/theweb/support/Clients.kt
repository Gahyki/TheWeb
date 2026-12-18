package com.gahyki.theweb.support

import com.gahyki.theweb.http.Cookies
import com.gahyki.theweb.json.JsonValue
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import java.io.ByteArrayOutputStream
import java.net.Socket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/** Client addresses no earlier request of the app used: `prefix`.0.1, `prefix`.0.2, and on. */
class FreshIps(private val prefix: String) {
    private val count = AtomicInteger()

    fun next(): String = count.incrementAndGet().let { "$prefix.${(it / 250) % 250}.${it % 250 + 1}" }
}

/** One answer, with every header as sent (names lowercased). */
class Answer(val status: Int, val headers: Map<String, List<String>>, val body: ByteArray) {
    val text: String get() = body.toString(Charsets.UTF_8)

    fun header(name: String): String? = headers[name.lowercase()]?.firstOrNull()

    fun all(name: String): List<String> = headers[name.lowercase()] ?: emptyList()

    fun json(): JsonValue = StrictJson.parse(text)

    val setCookies: List<String> get() = all("set-cookie")

    override fun toString(): String = "$status $text"
}

/**
 * A JDK HTTP client with a cookie jar that drops cleared cookies (Max-Age=0 or an empty value),
 * as the TypeScript backend's test harness did.
 */
class TestClient(private val baseUrl: String) {
    private val http: HttpClient = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).connectTimeout(Duration.ofSeconds(5)).build()
    val jar = ConcurrentHashMap<String, String>()

    /** Headers every request gets, e.g. Origin or X-Forwarded-For. */
    val defaults = ConcurrentHashMap<String, String>()

    fun cookieHeader(): String? = jar.entries.joinToString("; ") { "${it.key}=${it.value}" }.ifEmpty { null }

    fun get(path: String, headers: Map<String, String> = emptyMap()): Answer = send("GET", path, null, headers)

    fun head(path: String, headers: Map<String, String> = emptyMap()): Answer = send("HEAD", path, null, headers)

    /** POSTs `body` as JSON (a Map, a List or a JSON string). */
    fun post(path: String, body: Any? = emptyMap<String, Any?>(), headers: Map<String, String> = emptyMap()): Answer {
        val text = when (body) {
            null -> null
            is String -> body
            else -> JsonWriter.write(body)
        }
        val all = if (text == null || headers.keys.any { it.equals("Content-Type", true) }) headers else mapOf("Content-Type" to "application/json") + headers
        return send("POST", path, text?.toByteArray(Charsets.UTF_8), all)
    }

    fun send(method: String, path: String, body: ByteArray?, headers: Map<String, String> = emptyMap()): Answer {
        val builder = HttpRequest.newBuilder(URI.create(baseUrl + path)).timeout(Duration.ofSeconds(30))
        for ((name, value) in defaults) if (headers.keys.none { it.equals(name, true) }) builder.header(name, value)
        for ((name, value) in headers) builder.header(name, value)
        if (headers.keys.none { it.equals("Cookie", true) }) cookieHeader()?.let { builder.header("Cookie", it) }
        builder.method(method, if (body == null) HttpRequest.BodyPublishers.noBody() else HttpRequest.BodyPublishers.ofByteArray(body))
        val response = http.send(builder.build(), HttpResponse.BodyHandlers.ofByteArray())
        val answer = Answer(response.statusCode(), response.headers().map().mapKeys { it.key.lowercase() }, response.body())
        for (line in answer.setCookies) keep(line)
        return answer
    }

    private fun keep(line: String) {
        val pair = line.substringBefore(';')
        val name = pair.substringBefore('=')
        val value = pair.substringAfter('=', "")
        val cleared = value.isEmpty() || Regex("(?i);\\s*Max-Age=0(?:;|$)").containsMatchIn(line)
        if (cleared) jar.remove(name) else jar[name] = value
    }

    companion object {
        fun cookiesOf(answer: Answer): Map<String, String> = Cookies.parse(answer.setCookies.joinToString("; ") { it.substringBefore(';') })
    }
}

/** A raw HTTP/1.1 exchange, for exact Host headers, odd paths and broken bodies. */
class RawHttp(private val host: String, private val port: Int) {
    fun exchange(request: String): Answer = exchange(request.toByteArray(Charsets.ISO_8859_1))

    fun exchange(request: ByteArray): Answer = parse(send(request))

    /** The answer's bytes as sent, for an answer with no status line. */
    fun send(request: ByteArray): ByteArray {
        Socket(host, port).use { socket ->
            socket.soTimeout = 15_000
            socket.getOutputStream().apply {
                write(request)
                flush()
            }
            socket.shutdownOutput()
            return socket.getInputStream().readAllBytes()
        }
    }

    /** A request with `Connection: close` and the given lines. */
    fun request(method: String, path: String, headers: List<String> = listOf("Host: 127.0.0.1"), body: ByteArray? = null): Answer {
        val head = StringBuilder("$method $path HTTP/1.1\r\n")
        for (header in headers) head.append(header).append("\r\n")
        if (body != null && headers.none { it.startsWith("Content-Length", true) || it.startsWith("Transfer-Encoding", true) }) {
            head.append("Content-Length: ${body.size}\r\n")
        }
        head.append("Connection: close\r\n\r\n")
        val out = ByteArrayOutputStream()
        out.write(head.toString().toByteArray(Charsets.ISO_8859_1))
        if (body != null) out.write(body)
        return exchange(out.toByteArray())
    }

    companion object {
        fun parse(bytes: ByteArray): Answer {
            val text = bytes.toString(Charsets.ISO_8859_1)
            val end = text.indexOf("\r\n\r\n")
            require(end >= 0) { "No complete answer: $text" }
            val lines = text.substring(0, end).split("\r\n")
            val status = lines[0].split(' ')[1].toInt()
            val headers = LinkedHashMap<String, MutableList<String>>()
            for (line in lines.drop(1)) {
                val colon = line.indexOf(':')
                headers.getOrPut(line.substring(0, colon).trim().lowercase()) { ArrayList() }.add(line.substring(colon + 1).trim())
            }
            var body = bytes.copyOfRange(end + 4, bytes.size)
            if (headers["transfer-encoding"]?.firstOrNull()?.equals("chunked", true) == true) body = unchunk(body)
            return Answer(status, headers, body)
        }

        private fun unchunk(bytes: ByteArray): ByteArray {
            val out = ByteArrayOutputStream()
            var i = 0
            while (i < bytes.size) {
                val lineEnd = (i until bytes.size - 1).first { bytes[it] == '\r'.code.toByte() && bytes[it + 1] == '\n'.code.toByte() }
                val size = String(bytes, i, lineEnd - i, Charsets.ISO_8859_1).substringBefore(';').trim().toInt(16)
                if (size == 0) break
                out.write(bytes, lineEnd + 2, size)
                i = lineEnd + 2 + size + 2
            }
            return out.toByteArray()
        }
    }
}
