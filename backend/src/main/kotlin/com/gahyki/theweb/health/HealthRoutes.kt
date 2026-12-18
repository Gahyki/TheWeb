package com.gahyki.theweb.health

import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.obj
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration

@Configuration(proxyBeanMethods = false)
class HealthRoutes {
    /** No database or SMTP check; it answers with no settings at all. */
    @Bean
    fun healthRoute(): RouteSpec = RouteSpec(
        method = "GET",
        path = "/api/health",
        family = ErrorFamily.API,
        body = BodyKind.None,
        needsSignIn = false,
        guard = Guard.NONE,
    ) { Reply.json(200, obj("status" to "ok")) }
}
