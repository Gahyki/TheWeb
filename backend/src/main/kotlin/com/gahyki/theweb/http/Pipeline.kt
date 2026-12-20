package com.gahyki.theweb.http

import com.gahyki.theweb.config.Logs
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.crypto.CookieSigner
import com.gahyki.theweb.validation.ObjectSchema
import jakarta.servlet.Filter
import jakarta.servlet.FilterChain
import jakarta.servlet.ServletRequest
import jakarta.servlet.ServletResponse
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.security.web.firewall.RequestRejectedException
import java.time.Clock

/** Every route, by exact method and path. */
class RouteTable(routes: List<RouteSpec>) {
    private val byKey: Map<String, RouteSpec> = buildMap {
        for (route in routes) {
            val key = "${route.method} ${route.path}"
            require(key !in this) { "$key is defined twice." }
            put(key, route)
        }
    }

    val routes: Collection<RouteSpec> get() = byKey.values

    /** The route for the method and the path as sent; HEAD finds GET routes. */
    fun find(method: String, path: String): RouteSpec? = byKey["${if (method == "HEAD") "GET" else method} $path"]
}

/**
 * The request pipeline, in order: header policy, route table (a route that is off counts as
 * absent), sign-in on or off, body shape, Host and Origin, then the schema and the handler. The firewall has already refused methods
 * other than GET, HEAD and POST and paths that aren't normalized.
 */
class Pipeline(
    private val table: RouteTable,
    private val settings: Settings,
    private val clock: Clock,
    private val guard: OriginGuard,
    private val clientIp: ClientIp,
    private val signer: CookieSigner?,
    private val gate: GateRoute,
) {
    fun handle(request: HttpServletRequest, response: HttpServletResponse) {
        val path = request.requestURI ?: "/"
        val method = request.method
        val api = HeaderPolicy.isApiPath(path)
        HeaderPolicy.apply(response, api)
        val route = table.find(method, path)?.takeIf { it.enabled() }
        val reply = try {
            when {
                route != null -> route(route, request, method, path)
                api -> Reply.NOT_FOUND_API
                else -> gate(request, response, method, path)
            }
        } catch (error: RequestRejectedException) {
            throw error
        } catch (error: Exception) {
            when {
                route?.family == ErrorFamily.AUTH -> Reply.empty(500).also { Logs.failure("Unhandled API error.", error) }
                api || route != null -> unhandledApiError(error)
                else -> Reply.text(500, "Internal server error.").also { Logs.failure("Unhandled API error.", error) }
            }
        }
        write(response, reply, method == "HEAD")
    }

    private fun gate(request: HttpServletRequest, response: HttpServletResponse, method: String, path: String): Reply {
        GateHeaders.apply(response)
        if (method != "GET" && method != "HEAD") return Reply.text(404, "Not found.")
        if (BodyReader.hasBytes(request)) return Reply.text(400, "Bad request.")
        return gate.handle(Call(request, method, path, null, null, clientIp.of(request), request.getHeader("User-Agent"), clock.instant(), signer))
    }

    private fun route(route: RouteSpec, request: HttpServletRequest, method: String, path: String): Reply {
        if (route.needsSignIn && settings.signIn == null) return Reply.apiError(503, "Sign-in is not configured.")
        val body = when (val read = BodyReader.read(request, route.body)) {
            is BodyReader.Result.Refused -> return read.reply
            is BodyReader.Result.Ok -> read
        }
        val json = body.json
        val ip = clientIp.of(request)
        val userAgent = request.getHeader("User-Agent")
        guard.check(request, route.guard)?.let { refused ->
            route.onRefused(Refusal(refused.reply.status, refused.code, json, ip, userAgent, clock.instant()))
            return refused.reply
        }
        val kind = route.body
        val fields = if (kind is BodyKind.Schema) {
            when (val result = kind.schema.validate(json)) {
                is ObjectSchema.Result.Valid -> result.fields
                is ObjectSchema.Result.Invalid -> {
                    route.onRefused(Refusal(400, VALIDATION_ERROR, json, ip, userAgent, clock.instant()))
                    return Reply.authError(400, result.message, VALIDATION_ERROR)
                }
            }
        } else {
            null
        }
        return route.handler(Call(request, method, path, json, fields, ip, userAgent, clock.instant(), signer, body.form))
    }

    companion object {
        const val VALIDATION_ERROR = "VALIDATION_ERROR"

        /** Express's answer to a failure: the log line `Unhandled API error.` and 500 `{"error":"Internal server error."}`. */
        fun unhandledApiError(error: Throwable): Reply {
            Logs.failure("Unhandled API error.", error)
            return Reply.apiError(500, "Internal server error.")
        }

        fun write(response: HttpServletResponse, reply: Reply, head: Boolean) {
            response.status = reply.status
            for ((name, value) in reply.headers) {
                if (name.equals("Set-Cookie", ignoreCase = true)) response.addHeader(name, value) else response.setHeader(name, value)
            }
            if (reply.contentType != null) response.setHeader("Content-Type", reply.contentType)
            response.setContentLengthLong(reply.body.size.toLong())
            if (!head && reply.body.isNotEmpty()) response.outputStream.write(reply.body)
            response.flushBuffer()
        }
    }
}

/** The pipeline as the last filter of Spring Security's chain; it answers every request itself. */
class PipelineFilter(private val pipeline: Pipeline) : Filter {
    override fun doFilter(request: ServletRequest, response: ServletResponse, chain: FilterChain) {
        pipeline.handle(request as HttpServletRequest, response as HttpServletResponse)
    }
}
