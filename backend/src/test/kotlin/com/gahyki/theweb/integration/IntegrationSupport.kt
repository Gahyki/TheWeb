package com.gahyki.theweb.integration

import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.gate.GateBuild
import com.gahyki.theweb.gate.GateBuilds
import com.gahyki.theweb.json.JsonArray
import com.gahyki.theweb.json.JsonObject
import com.gahyki.theweb.json.JsonString
import com.gahyki.theweb.support.Answer
import com.gahyki.theweb.support.FreshIps
import com.gahyki.theweb.support.TestClient
import com.gahyki.theweb.support.TestEnv
import com.gahyki.theweb.support.TotpHelper.codeAt
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.nio.file.Files
import java.nio.file.Path

/** The landing and the sandbox page the gate serves in these tests, written once into a temporary directory. */
object GateFiles {
    const val LANDING = "<!doctype html><title>The landing</title>"
    const val SANDBOX = "<!doctype html><title>The sandbox</title>"
    val base: Path = Files.createTempDirectory("theweb-gate").also { dir ->
        Files.createDirectories(dir.resolve("dist"))
        Files.writeString(dir.resolve("dist/index.html"), LANDING)
        Files.createDirectories(dir.resolve("build/sandbox/sandbox-assets"))
        Files.writeString(dir.resolve("build/sandbox/index.html"), SANDBOX)
        Files.writeString(dir.resolve("build/sandbox/sandbox-assets/index-a1.js"), "console.log(1);")
    }
}

@TestConfiguration(proxyBeanMethods = false)
class WithGateFiles {
    @Bean
    @Primary
    fun integrationGateBuilds(contract: AppContract): GateBuilds = GateBuilds(
        GateBuild(GateFiles.base.resolve(contract.appDir), null),
        GateBuild(GateFiles.base.resolve(contract.sandboxDir), contract.sandboxAssets.removePrefix("/")),
    )
}

/** A browser-like client: the app's origin, its own forwarded address per request, and a cookie jar. */
class Visitor(private val client: TestClient) {
    private val ips = FreshIps("198.51")

    fun post(path: String, body: Any?, origin: String = TestEnv.ORIGIN, userAgent: String? = null): Answer {
        val headers = linkedMapOf("Origin" to origin, "X-Forwarded-For" to nextIp())
        if (userAgent != null) headers["User-Agent"] = userAgent
        return client.post(path, body, headers)
    }

    fun get(path: String): Answer = client.get(path, mapOf("X-Forwarded-For" to nextIp()))

    fun forget() = client.jar.clear()

    private fun nextIp() = ips.next()
}

fun Answer.obj(): JsonObject = json() as JsonObject

fun Answer.text(key: String): String = (obj()[key] as JsonString).value

fun Answer.texts(key: String): List<String> = (obj()[key] as JsonArray).items.map { (it as JsonString).value }

/** A six-digit code that none of the steps around `step` gives. */
fun wrongCodeAt(totpURI: String, step: Long): String {
    val taken = (-1L..1L).map { codeAt(totpURI, step + it) }.toSet()
    return (0..999_999).asSequence().map { it.toString().padStart(6, '0') }.first { it !in taken }
}
