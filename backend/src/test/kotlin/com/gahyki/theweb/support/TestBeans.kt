package com.gahyki.theweb.support

import com.gahyki.theweb.events.AuthEvent
import com.gahyki.theweb.events.AuthEventSink
import com.gahyki.theweb.invites.CreatedInvite
import com.gahyki.theweb.invites.InviteBook
import com.gahyki.theweb.invites.OpenInvite
import com.gahyki.theweb.invites.OwnerError
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.limits.Budget
import com.gahyki.theweb.limits.Budgets
import com.gahyki.theweb.mail.Mail
import com.gahyki.theweb.mail.Mailer
import com.gahyki.theweb.mail.SendResult
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Primary
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference

/** A clock a test sets and moves. */
class MutableClock(start: Instant = TestClock.START) : Clock() {
    private val now = AtomicReference(start)

    fun set(instant: Instant) = now.set(instant)

    fun advance(by: Duration) {
        now.updateAndGet { it.plus(by) }
    }

    override fun instant(): Instant = now.get()

    override fun getZone(): ZoneId = ZoneOffset.UTC

    override fun withZone(zone: ZoneId): Clock = Clock.fixed(instant(), zone)
}

/** Every test app gets the settable clock. */
@TestConfiguration(proxyBeanMethods = false)
class TestBeans {
    @Bean
    @Primary
    fun mutableClock(): MutableClock = MutableClock()
}

class RecordingMailer(@Volatile var result: SendResult = SendResult.SENT, @Volatile var delay: Duration = Duration.ZERO) : Mailer {
    val sent = CopyOnWriteArrayList<Mail>()

    override val configured: Boolean get() = result != SendResult.NOT_CONFIGURED

    override fun send(mail: Mail): SendResult {
        if (!delay.isZero) Thread.sleep(delay)
        sent.add(mail)
        return result
    }
}

class RecordingAuthEventSink : AuthEventSink {
    val events = CopyOnWriteArrayList<AuthEvent>()

    override fun record(event: AuthEvent) {
        events.add(event)
    }
}

@TestConfiguration(proxyBeanMethods = false)
class WithRecordingMailer {
    @Bean
    @Primary
    fun recordingMailer(): RecordingMailer = RecordingMailer()
}

@TestConfiguration(proxyBeanMethods = false)
class WithRecordingSink {
    @Bean
    @Primary
    fun recordingAuthEventSink(): RecordingAuthEventSink = RecordingAuthEventSink()
}

/** Budgets so high that only the per-IP limits refuse. */
@TestConfiguration(proxyBeanMethods = false)
class WithOpenBudgets {
    @Bean
    @Primary
    fun openBudgets(): Budgets = Budgets(Budget(1_000_000, 1_000_000), Budget(1_000_000, 1_000_000), Budget(1_000_000, 1_000_000))
}

/** An in-memory InviteBook for code that needs one without registration's. */
class FakeInviteBook : InviteBook {
    val invites = CopyOnWriteArrayList<Pair<CreatedInvite, Instant>>()

    override fun create(ownerEmail: String, email: String, role: Role, now: Instant): CreatedInvite {
        if (role == Role.OWNER) throw OwnerError("An invite is for a member or premium account; the owner can't be invited.")
        if (email == ownerEmail) throw OwnerError("That is the owner's email; the owner can't be invited.")
        val replaced = cancel(email, now) > 0
        val invite = CreatedInvite(email, role, "x".repeat(32), now.plus(Duration.ofDays(7)), replaced)
        invites.add(invite to now)
        return invite
    }

    override fun list(now: Instant): List<OpenInvite> = invites.filter { it.first.expiresAt > now }
        .map { (invite, createdAt) -> OpenInvite(invite.email, invite.role, createdAt, invite.expiresAt, 0, false) }

    override fun cancel(email: String, now: Instant): Int {
        val open = invites.filter { it.first.email == email && it.first.expiresAt > now }
        invites.removeAll(open.toSet())
        return open.size
    }
}
