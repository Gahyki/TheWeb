package com.gahyki.theweb.http

import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.obj
import com.gahyki.theweb.validation.ObjectSchema
import com.gahyki.theweb.validation.Patterns
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.util.concurrent.CopyOnWriteArrayList

/** What the stub routes saw. */
class StubLog {
    val refusals = CopyOnWriteArrayList<Refusal>()
    val calls = CopyOnWriteArrayList<Call>()

    /** Whether the /api/stub/off routes are on. */
    @Volatile
    var offRoutesOn = false
}

/** Routes under /api/stub, for pipeline tests; no section owns those paths. */
@TestConfiguration(proxyBeanMethods = false)
class StubRoutes {
    @Bean
    fun stubLog(): StubLog = StubLog()

    /** The fallback's answer, so these tests see the pipeline, not the site's gate. */
    @Bean
    @Primary
    fun stubGate(): GateRoute = GateRoute { Reply.text(404, "Not found.") }

    private val schema = ObjectSchema.of {
        string("code", pattern = Patterns.TOTP_CODE)
        string("note", maxLength = 20, required = false)
    }

    @Bean
    fun stubSignIn(log: StubLog) = RouteSpec("POST", "/api/stub/sign-in", ErrorFamily.AUTH, BodyKind.Schema(schema), true, Guard.SIGN_IN, { log.refusals.add(it) }) { call ->
        log.calls.add(call)
        Reply.json(200, obj("code" to call.schemaFields().string("code"), "ip" to call.ip, "session" to call.signedCookie("better-auth.session_token")), ErrorFamily.AUTH)
    }

    @Bean
    fun stubEmpty(log: StubLog) = RouteSpec("POST", "/api/stub/empty", ErrorFamily.AUTH, BodyKind.Schema(ObjectSchema.EMPTY), true, Guard.SIGN_IN, { log.refusals.add(it) }) {
        Reply.json(200, obj("success" to true), ErrorFamily.AUTH)
    }

    @Bean
    fun stubSite(log: StubLog) = RouteSpec("POST", "/api/stub/site", ErrorFamily.API, BodyKind.Json, false, Guard.SITE, { log.refusals.add(it) }) { call ->
        log.calls.add(call)
        Reply.json(202, obj("body" to JsonWriter.write(call.json)))
    }

    @Bean
    fun stubForm(log: StubLog) = RouteSpec("POST", "/api/stub/form", ErrorFamily.API, BodyKind.Form, false, Guard.HOST_ONLY, { log.refusals.add(it) }) { call ->
        log.calls.add(call)
        Reply.json(200, call.form)
    }

    @Bean
    fun stubOffPost(log: StubLog) = RouteSpec("POST", "/api/stub/off", ErrorFamily.API, BodyKind.Form, false, Guard.HOST_ONLY, { log.refusals.add(it) }, { log.offRoutesOn }) {
        Reply.json(200, obj("on" to true))
    }

    @Bean
    fun stubOffGet(log: StubLog) = RouteSpec("GET", "/api/stub/off", ErrorFamily.API, BodyKind.None, false, Guard.NONE, enabled = { log.offRoutesOn }) {
        Reply.json(200, obj("on" to true))
    }

    @Bean
    fun stubGet() = RouteSpec("GET", "/api/stub/get", ErrorFamily.API, BodyKind.None, false, Guard.NONE) { call ->
        Reply.json(200, obj("ip" to call.ip)).withHeader("Cache-Control", "private, max-age=60")
    }

    @Bean
    fun stubSignedIn() = RouteSpec("GET", "/api/stub/signed-in", ErrorFamily.API, BodyKind.None, true, Guard.NONE) {
        Reply.json(200, obj("ok" to true))
    }

    @Bean
    fun stubApiFails() = RouteSpec("GET", "/api/stub/fails", ErrorFamily.API, BodyKind.None, false, Guard.NONE) {
        error("Detail: Failing row contains (secret)\nsecond line")
    }

    @Bean
    fun stubAuthFails() = RouteSpec("POST", "/api/stub/auth-fails", ErrorFamily.AUTH, BodyKind.Schema(ObjectSchema.EMPTY), false, Guard.NONE) {
        error("boom")
    }
}
