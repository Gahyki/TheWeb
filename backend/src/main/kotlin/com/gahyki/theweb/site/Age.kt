package com.gahyki.theweb.site

import com.gahyki.theweb.config.BirthMonth
import com.gahyki.theweb.config.Settings
import com.gahyki.theweb.http.BodyKind
import com.gahyki.theweb.http.ErrorFamily
import com.gahyki.theweb.http.Guard
import com.gahyki.theweb.http.Reply
import com.gahyki.theweb.http.RouteSpec
import com.gahyki.theweb.json.obj
import java.time.Instant
import java.time.YearMonth
import java.time.ZoneId

object ProfileAge {
    /** Full years, counted from the 1st of the birth month at midnight in `zone`. */
    fun at(birth: BirthMonth, zone: ZoneId, now: Instant): Int {
        val today = YearMonth.from(now.atZone(zone))
        return today.year - birth.year - if (today.monthValue < birth.month) 1 else 0
    }

    /** GET /api/age: the age alone, cached by the browser for an hour. */
    fun route(settings: Settings): RouteSpec = RouteSpec(
        method = "GET",
        path = "/api/age",
        family = ErrorFamily.API,
        body = BodyKind.None,
        needsSignIn = false,
        guard = Guard.NONE,
    ) { call ->
        val birth = settings.birthMonth
        if (birth == null) {
            Reply.apiError(503, "Age display is not configured.")
        } else {
            Reply.json(200, obj("age" to at(birth, settings.timeZone, call.now))).withHeader("Cache-Control", "private, max-age=3600")
        }
    }
}
