package com.gahyki.theweb.support

import ch.qos.logback.classic.Logger
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.AppenderBase
import org.slf4j.LoggerFactory
import java.util.concurrent.CopyOnWriteArrayList

/** Collects every log line while open: the message, and an attached exception's text in full. */
class LogCapture : AutoCloseable {
    private val captured = CopyOnWriteArrayList<String>()
    private val root = LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME) as Logger
    private val appender = object : AppenderBase<ILoggingEvent>() {
        override fun append(event: ILoggingEvent) {
            val error = event.throwableProxy?.let { proxy ->
                generateSequence(proxy) { it.cause }.joinToString("\n") { "${it.className}: ${it.message}" }
            }
            captured.add(if (error == null) event.formattedMessage else "${event.formattedMessage}\n$error")
        }
    }

    init {
        appender.start()
        root.addAppender(appender)
    }

    val lines: List<String> get() = captured.toList()

    fun contains(text: String): Boolean = captured.any { text in it }

    fun count(text: String): Int = captured.count { text in it }

    fun clear() = captured.clear()

    override fun close() {
        root.detachAppender(appender)
        appender.stop()
    }
}
