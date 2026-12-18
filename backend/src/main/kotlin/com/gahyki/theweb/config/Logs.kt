package com.gahyki.theweb.config

import org.slf4j.Logger
import org.slf4j.LoggerFactory

/** Log lines: an error's first line only, since later lines can carry row values or secrets. */
object Logs {
    val log: Logger = LoggerFactory.getLogger("theweb")

    fun firstLine(error: Throwable): String {
        val message = error.message?.lineSequence()?.firstOrNull()?.trim()
        return if (message.isNullOrEmpty()) error.javaClass.simpleName else message
    }

    fun failure(message: String, error: Throwable) {
        log.error("{} {}", message, firstLine(error))
    }

    fun error(message: String) {
        log.error(message)
    }

    fun warn(message: String) {
        log.warn(message)
    }

    fun info(message: String) {
        log.info(message)
    }
}
