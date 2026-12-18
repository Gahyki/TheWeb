package com.gahyki.theweb.http

import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.crypto.CookieSigner
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.apache.catalina.connector.Request
import org.apache.catalina.connector.Response
import org.apache.catalina.core.StandardHost
import org.apache.catalina.valves.ErrorReportValve
import org.apache.coyote.http11.AbstractHttp11Protocol
import org.apache.coyote.http11.Http11InputBuffer
import org.apache.coyote.http11.RequestTargetTooLongException
import org.apache.tomcat.util.http.MimeHeaders
import org.apache.tomcat.util.res.StringManager
import org.springframework.boot.tomcat.servlet.TomcatServletWebServerFactory
import org.springframework.boot.web.server.WebServerFactoryCustomizer
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.core.Ordered
import org.springframework.security.config.annotation.web.builders.HttpSecurity
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity
import org.springframework.security.web.SecurityFilterChain
import org.springframework.security.web.access.intercept.AuthorizationFilter
import org.springframework.security.web.firewall.HttpFirewall
import org.springframework.security.web.firewall.RequestRejectedException
import org.springframework.security.web.firewall.RequestRejectedHandler
import org.springframework.security.web.firewall.StrictHttpFirewall
import java.net.InetAddress
import java.time.Clock

@Configuration(proxyBeanMethods = false)
@EnableWebSecurity
class HttpConfig {
    /**
     * GET, HEAD and POST only, and normalized paths: no `//`, `..`, encoded slashes, `;` or `%25`.
     * Header values may hold any byte Node took: tab, visible ASCII, space and bytes 0x80 to 0xFF,
     * which Tomcat reads as ISO-8859-1, so a UTF-8 `ß` in a cookie isn't a control character.
     */
    @Bean
    fun httpFirewall(): HttpFirewall = StrictHttpFirewall().apply {
        setAllowedHttpMethods(listOf("GET", "HEAD", "POST"))
        setAllowedHeaderValues(::isHeaderText)
    }

    @Bean
    fun requestRejectedHandler(): RequestRejectedHandler = FirewallRefusal()

    @Bean
    fun routeTable(routes: List<RouteSpec>): RouteTable = RouteTable(routes)

    @Bean
    fun clientIp(settings: Settings): ClientIp = ClientIp(settings.trustProxyHops)

    @Bean
    fun originGuard(settings: Settings, clock: Clock): OriginGuard = OriginGuard(settings, clock)

    @Bean
    fun pipeline(
        table: RouteTable,
        settings: Settings,
        clock: Clock,
        guard: OriginGuard,
        clientIp: ClientIp,
        signer: CookieSigner,
        gate: GateRoute,
    ): Pipeline = Pipeline(table, settings, clock, guard, clientIp, signer.takeIf { settings.signIn != null }, gate)

    /** Every Spring Security default off; the pipeline answers every request. */
    @Bean
    fun securityFilterChain(http: HttpSecurity, pipeline: Pipeline): SecurityFilterChain {
        http
            .csrf { it.disable() }
            .cors { it.disable() }
            .formLogin { it.disable() }
            .httpBasic { it.disable() }
            .logout { it.disable() }
            .requestCache { it.disable() }
            .anonymous { it.disable() }
            .securityContext { it.disable() }
            .sessionManagement { it.disable() }
            .headers { it.disable() }
            .servletApi { it.disable() }
            .exceptionHandling { it.disable() }
            .authorizeHttpRequests { it.anyRequest().permitAll() }
            .addFilterAfter(PipelineFilter(pipeline), AuthorizationFilter::class.java)
        return http.build()
    }

    @Bean
    fun tomcatCustomizer(settings: Settings): WebServerFactoryCustomizer<TomcatServletWebServerFactory> = TomcatSettings(settings)
}

/** What a header value may hold: tab, space, visible ASCII and obs-text (0x80 to 0xFF), as Node's parser took. */
fun isHeaderText(value: String): Boolean = value.all { it == '\t' || it in ' '..'~' || it in '\u0080'..'\u00ff' }

/** Address and port from Settings, applied after every property-based customizer. */
class TomcatSettings(private val settings: Settings) : WebServerFactoryCustomizer<TomcatServletWebServerFactory>, Ordered {
    override fun customize(factory: TomcatServletWebServerFactory) {
        factory.port = settings.port
        factory.address = InetAddress.getByName(settings.host)
        factory.addConnectorCustomizers({ connector ->
            // The firewall refuses %2F; Tomcat's own refusal would be a bare 400.
            connector.encodedSolidusHandling = "passthrough"
            // So TRACE reaches the firewall and gets its 404, not Tomcat's 405.
            connector.allowTrace = true
            // The characters browsers send unencoded and Node took; `#` and a path's `\` stay refused.
            (connector.protocolHandler as? AbstractHttp11Protocol<*>)?.apply {
                relaxedPathChars = RELAXED_PATH
                relaxedQueryChars = RELAXED_PATH + "\\"
                maxHeaderCount = Settings.MAX_HEADER_LINES
            }
        })
        // Spring Boot's error valve writes Tomcat's HTML page; ours takes its place.
        factory.addContextCustomizers({ context ->
            val host = context.parent as StandardHost
            host.pipeline.valves.filterIsInstance<ErrorReportValve>().forEach(host.pipeline::removeValve)
            host.pipeline.addValve(BareErrorReport())
            host.errorReportValveClass = BareErrorReport::class.java.name
        })
    }

    override fun getOrder(): Int = Ordered.LOWEST_PRECEDENCE

    private companion object {
        const val RELAXED_PATH = "\"<>[]^`{|}"
    }
}

/**
 * Tomcat's own error answers, such as for a request it can't parse, have no body, as Node's had,
 * and carry the header policy. A head over either cap is 431, as from Node, and Tomcat's 501
 * and 505 (a transfer coding or HTTP version it doesn't take) are 400.
 */
class BareErrorReport : ErrorReportValve() {
    override fun report(request: Request, response: Response, throwable: Throwable?) {
        if (response.status < 400 || response.contentWritten > 0 || !response.setErrorReported()) return
        val status = when {
            headTooLarge(throwable) -> 431
            response.status == 501 || response.status == 505 -> 400
            else -> null
        }
        if (status != null) {
            response.status = status
            // Tomcat closes the connection after these but doesn't always say so.
            response.setHeader("Connection", "close")
        }
        val api = HeaderPolicy.isApiPath(request.requestURI ?: "/")
        HeaderPolicy.apply(response, api)
        if (!api) GateHeaders.apply(response)
    }

    private companion object {
        /** Tomcat's message for a head over the cap, looked up as Tomcat looks it up. */
        val HEAD_TOO_LARGE: String? = StringManager.getManager(Http11InputBuffer::class.java).getString("iib.requestheadertoolarge.error")
        val TOO_MANY_HEADERS: String = StringManager.getManager(MimeHeaders::class.java).getString("headers.maxCountFail", Settings.MAX_HEADER_LINES)

        fun headTooLarge(error: Throwable?): Boolean =
            error is RequestTargetTooLongException ||
                (error is IllegalArgumentException && HEAD_TOO_LARGE != null && error.message == HEAD_TOO_LARGE) ||
                (error is IllegalStateException && error.message == TOO_MANY_HEADERS)
    }
}

/** A firewall refusal answers 404: the JSON one under /api, the gate's text one elsewhere. */
class FirewallRefusal : RequestRejectedHandler {
    override fun handle(request: HttpServletRequest, response: HttpServletResponse, error: RequestRejectedException) {
        val path = request.requestURI ?: "/"
        val api = HeaderPolicy.isApiPath(path)
        HeaderPolicy.apply(response, api)
        if (api) {
            Pipeline.write(response, Reply.NOT_FOUND_API, false)
        } else {
            GateHeaders.apply(response)
            Pipeline.write(response, Reply.text(404, "Not found."), false)
        }
    }
}
