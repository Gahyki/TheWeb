package com.gahyki.theweb.support

import ch.qos.logback.classic.Level
import ch.qos.logback.classic.Logger
import ch.qos.logback.classic.spi.ILoggingEvent
import ch.qos.logback.core.AppenderBase
import com.gahyki.theweb.config.Logs
import org.slf4j.LoggerFactory
import java.util.concurrent.CopyOnWriteArrayList

/** Collects every log line while open: the message, and an attached exception's text in full. */
class LogCapture : AutoCloseable {
    private class Line(val text: String, val level: Level, val app: Boolean)

    private val captured = CopyOnWriteArrayList<Line>()
    private val root = LoggerFactory.getLogger(org.slf4j.Logger.ROOT_LOGGER_NAME) as Logger
    private val appender = object : AppenderBase<ILoggingEvent>() {
        override fun append(event: ILoggingEvent) {
            val error = event.throwableProxy?.let { proxy ->
                generateSequence(proxy) { it.cause }.joinToString("\n") { "${it.className}: ${it.message}" }
            }
            val text = if (error == null) event.formattedMessage else "${event.formattedMessage}\n$error"
            captured.add(Line(text, event.level, event.loggerName == Logs.log.name))
        }
    }

    init {
        appender.start()
        root.addAppender(appender)
    }

    val lines: List<String> get() = captured.map { it.text }

    /** The lines logged at ERROR. */
    val errors: List<String> get() = captured.filter { it.level == Level.ERROR }.map { it.text }

    /** The app's own WARN lines; a library's warnings, such as a pool's under load, aren't among them. */
    val warnings: List<String> get() = captured.filter { it.level == Level.WARN && it.app }.map { it.text }

    fun contains(text: String): Boolean = captured.any { text in it.text }

    fun count(text: String): Int = captured.count { text in it.text }

    fun clear() = captured.clear()

    override fun close() {
        root.detachAppender(appender)
        appender.stop()
    }
}
