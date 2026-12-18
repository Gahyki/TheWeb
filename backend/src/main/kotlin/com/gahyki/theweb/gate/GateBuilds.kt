package com.gahyki.theweb.gate

import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.crypto.Hex
import com.gahyki.theweb.http.Call
import com.gahyki.theweb.http.Reply
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.FileTime
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** One file the gate serves, read into memory with its validators. */
class GateFile(val bytes: ByteArray, val contentType: String, modified: Instant) {
    val etag: String = "\"" + Hex.encode(MessageDigest.getInstance("SHA-256").digest(bytes)).take(32) + "\""
    private val lastModified: Instant = modified.truncatedTo(ChronoUnit.SECONDS)
    val lastModifiedText: String = HTTP_DATE.format(lastModified.atZone(ZoneOffset.UTC))

    /** 200 with the file, or 304 when the client's copy is current. Range is ignored. */
    fun reply(call: Call, extra: List<Pair<String, String>> = emptyList()): Reply {
        val headers = listOf("ETag" to etag, "Last-Modified" to lastModifiedText) + extra
        if (notModified(call)) return Reply(304, null, ByteArray(0), headers)
        return Reply(200, contentType, bytes, headers)
    }

    private fun notModified(call: Call): Boolean {
        val match = call.header("If-None-Match")
        if (match != null) return match.split(',').map { it.trim() }.any { it == "*" || it.removePrefix("W/") == etag }
        val since = call.header("If-Modified-Since") ?: return false
        val time = try {
            ZonedDateTime.parse(since.trim(), DateTimeFormatter.RFC_1123_DATE_TIME).toInstant()
        } catch (_: Exception) {
            return false
        }
        return !lastModified.isAfter(time)
    }

    companion object {
        const val HTML = "text/html; charset=utf-8"
        const val JAVASCRIPT = "text/javascript; charset=utf-8"
        const val CSS = "text/css; charset=utf-8"
        val HTTP_DATE: DateTimeFormatter = DateTimeFormatter.ofPattern("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US)
    }
}

/**
 * A build directory, held in memory as a fixed map from names to files. It is read when first
 * needed and again whenever its index.html changes size or modification time, so a build made
 * after the server started, or rebuilt by `--watch`, is served. No request path becomes a file path.
 */
class GateBuild(val dir: Path, private val assetsDir: String?) {
    class Loaded(val stamp: Stamp, val index: GateFile, val assets: Map<String, GateFile>)

    data class Stamp(val size: Long, val modified: FileTime)

    private val loaded = AtomicReference<Loaded?>(null)
    private val lock = ReentrantLock()

    /** The build as it is now, or null when its index.html is missing. */
    fun current(): Loaded? {
        val stamp = stamp(dir.resolve("index.html")) ?: return null
        loaded.get()?.takeIf { it.stamp == stamp }?.let { return it }
        return lock.withLock {
            loaded.get()?.takeIf { it.stamp == stamp } ?: load(stamp)?.also { loaded.set(it) }
        }
    }

    private fun load(stamp: Stamp): Loaded? {
        val index = read(dir.resolve("index.html"), GateFile.HTML) ?: return null
        val assets = LinkedHashMap<String, GateFile>()
        if (assetsDir != null) {
            val folder = dir.resolve(assetsDir)
            if (Files.isDirectory(folder, LinkOption.NOFOLLOW_LINKS)) {
                val names = try {
                    Files.list(folder).use { entries -> entries.map { it.fileName.toString() }.toList() }
                } catch (_: IOException) {
                    emptyList()
                }
                for (name in names.sorted()) {
                    if (!ASSET_NAME.matches(name)) continue
                    val type = typeOf(name) ?: continue
                    read(folder.resolve(name), type)?.let { assets[name] = it }
                }
            }
        }
        return Loaded(stamp, index, assets)
    }

    companion object {
        /** The only asset names served: a letter or digit, then letters, digits, `.`, `_` and `-`. */
        val ASSET_NAME = Regex("[A-Za-z0-9][A-Za-z0-9._-]*")

        fun typeOf(name: String): String? = when {
            name.endsWith(".js") -> GateFile.JAVASCRIPT
            name.endsWith(".css") -> GateFile.CSS
            else -> null
        }

        private fun stamp(file: Path): Stamp? = try {
            val attributes = Files.readAttributes(file, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
            if (attributes.isRegularFile) Stamp(attributes.size(), attributes.lastModifiedTime()) else null
        } catch (_: IOException) {
            null
        }

        /** A regular file, never through a link. */
        private fun read(file: Path, type: String): GateFile? = try {
            val attributes = Files.readAttributes(file, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
            if (!attributes.isRegularFile) null else GateFile(Files.readAllBytes(file), type, attributes.lastModifiedTime().toInstant())
        } catch (_: IOException) {
            null
        }
    }
}

/** The site's build, whose index.html is the landing, and the sandbox build with its assets. */
class GateBuilds(val app: GateBuild, val sandbox: GateBuild) {
    companion object {
        /** contract/app.json's directories under `base`, the working directory in production. */
        fun under(base: Path, contract: AppContract): GateBuilds = GateBuilds(
            GateBuild(base.resolve(contract.appDir), null),
            GateBuild(base.resolve(contract.sandboxDir), contract.sandboxAssets.removePrefix("/")),
        )
    }
}
