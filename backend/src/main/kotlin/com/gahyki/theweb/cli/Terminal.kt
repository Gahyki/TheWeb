package com.gahyki.theweb.cli

import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.validation.jsTrim
import sun.misc.Signal
import java.io.Console
import java.io.PrintStream
import java.nio.charset.Charset
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicReference
import kotlin.system.exitProcess

/** Ctrl-C, or the end of input, at a prompt. */
class Stopped : RuntimeException("Stopped.")

/** What the owner scripts say and ask; tests pass their own. */
interface Prompts {
    /** Whether the script can ask: only on a terminal. Off one, settings come from the shell alone. */
    val interactive: Boolean

    fun say(text: String)

    /** A visible answer comes back trimmed; a hidden one exactly as typed, spaces included. */
    fun ask(question: String, hidden: Boolean = false): String

    /** Asks for a password twice and returns it once both match. */
    fun askNewPassword(label: String): String {
        val password = ask("$label: ", hidden = true)
        if (ask("Repeat the password: ", hidden = true) != password) throw OwnerError("The passwords do not match.")
        return password
    }

    /** Draws the otpauth URI as a QR code, where the output can show one. */
    fun showQr(uri: String) {}

    /** Says `notice`, then waits `millis`; Ctrl-C ends the wait with Stopped, as it ends a prompt, from the notice on. */
    fun pause(millis: Long, notice: () -> Unit = {}) {
        notice()
        Thread.sleep(millis)
    }
}

/**
 * The real terminal. Prompts need a Console, which Java gives only when stdin and stdout are both a
 * terminal. Both its charsets must be UTF-8: stdout.encoding, which Console.charset() reports, and
 * stdin.encoding, which decodes what is typed. Under LC_ALL=C each non-ASCII byte would come back
 * as U+FFFD, so a typed password would quietly change.
 */
class ConsoleTerminal(private val console: Console?, private val out: PrintStream = System.out) : Prompts {
    private val pending = AtomicReference<CompletableFuture<String>?>()

    override val interactive: Boolean get() = console != null

    override fun say(text: String) {
        out.println(text)
    }

    override fun ask(question: String, hidden: Boolean): String {
        val console = usableConsole()
        out.flush()
        val answer = CompletableFuture<String>()
        pending.set(answer)
        // Read on another thread, so Ctrl-C can end the wait while the read blocks.
        Thread.ofPlatform().daemon().start {
            try {
                val text = if (hidden) console.readPassword("%s", question)?.let(::String) else console.readLine("%s", question)
                if (text == null) answer.completeExceptionally(Stopped()) else answer.complete(text)
            } catch (error: Throwable) {
                answer.completeExceptionally(error)
            }
        }
        try {
            val text = answer.get()
            return if (hidden) text else text.jsTrim()
        } catch (error: ExecutionException) {
            val cause = error.cause ?: error
            // Neither Ctrl-C nor the end of input ends the line on screen.
            if (cause is Stopped) out.println()
            throw cause
        } finally {
            pending.set(null)
        }
    }

    override fun pause(millis: Long, notice: () -> Unit) {
        val wake = CompletableFuture<String>()
        pending.set(wake)
        try {
            notice()
            wake.get(millis, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
        } catch (error: ExecutionException) {
            // The terminal's ^C stays on its own line.
            out.println()
            throw error.cause ?: error
        } finally {
            pending.set(null)
        }
    }

    override fun showQr(uri: String) {
        if (console != null) TerminalQr.render(uri)?.let(out::println)
    }

    /** Ctrl-C ends a prompt or a pause with Stopped; anywhere else it stops the script at once. */
    fun stopOnCtrlC(err: PrintStream = System.err) {
        Signal.handle(Signal("INT")) { ctrlC(err) { exitProcess(it) } }
    }

    fun ctrlC(err: PrintStream, exit: (Int) -> Unit) {
        val waiting = pending.getAndSet(null)
        if (waiting != null) {
            waiting.completeExceptionally(Stopped())
        } else {
            out.flush()
            err.println("Stopped.")
            exit(1)
        }
    }

    private fun usableConsole(): Console {
        val console = console ?: throw OwnerError(TERMINAL_STOP)
        val input = System.getProperty("stdin.encoding")?.let { name -> runCatching { Charset.forName(name) }.getOrNull() }
        if (console.charset() != Charsets.UTF_8 || input != Charsets.UTF_8) throw OwnerError(LOCALE_STOP)
        return console
    }

    companion object {
        const val LOCALE_STOP = "Set a UTF-8 locale (for example LANG=C.UTF-8) and run this again."
        const val TERMINAL_STOP = "Run this on a terminal, with neither its input nor its output piped or redirected: it needs to ask questions."

        fun system(): ConsoleTerminal = ConsoleTerminal(System.console())
    }
}
