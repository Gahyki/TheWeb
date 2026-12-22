# The Kotlin backend

How the backend is built and why. It replaced the Express API (`server/`, `api/`) and the owner scripts (`scripts/`) with Kotlin. The React SPA (`src/`) stays and Vite still builds it.

Here "today" and "as today" mean the TypeScript backend as it ran before the switch. Section 9 lists every change from it, and section 16 what is not verified yet.

## 1. In short

- The backend is a Gradle project in `backend/`: Kotlin on Java 25, Spring Boot with Spring MVC on virtual threads, Spring Security with an explicit filter chain, plain SQL through `JdbcClient`.
- Every account keeps working with its current password, TOTP app and backup codes. Kotlin reads and writes Better Auth 1.7.30's stored formats (section 6). Each format was checked against values Better Auth itself made.
- Sessions carry over in both directions, because Kotlin uses the same session rows and the same signed cookie. A reset at cutover is allowed but not needed (section 11).
- Sign-in keeps Better Auth's email rule, so no account that signs in today is refused. The stricter email rule applies only to new emails (section 7.3).
- The database changes only by adding things. Two migrations add nullable columns: `0005_totp_last_step.sql` one, and `0007_user_names.sql` two (section 10). The TypeScript backend keeps working on the migrated database, so the TypeScript deployment stays a working rollback (section 11 says for how long). Another, `0006_oidc.sql`, adds three tables of its own and changes no other (section 10).
- TheWeb is also an OpenID Connect provider for the owner's own server-side apps, such as the Archive. It stays off until its two settings are set (section 5.6).
- Before the switch, `npm run settings:check` reads production's settings and stored data with Kotlin's rules, and a staged production deployment proves the container starts with production's settings (section 11).
- On Vercel the project moves to Services: a static `web` service (today's Vite build) and an `api` service on the Container runtime. That service runs a GraalVM native image (section 12).
- One validation layer sits at every entry point (section 7). Each hardening change has a test that fails without it (section 8). Every change to public behaviour is listed in section 9.

## 2. Stack and dependencies

Versions come from Maven Central metadata, and Gradle's from services.gradle.org, read on 2026-12-17.

| Piece | Version | Notes |
| --- | --- | --- |
| Java | 25 | Temurin 25.0.5+8 for the JVM build and tests; GraalVM Community 25.0.2 for the native image |
| Gradle | 9.9.4 | wrapper with `distributionSha256Sum` `b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b` (the published sum; check it against the downloaded zip) |
| Kotlin | 2.4.21 | the version Spring Boot 4.2.1 manages (2.5.0 exists, but the BOM is tested with 2.4) |
| Spring Boot | 4.2.1 | brings Spring Framework 7.1.1, Spring Security 7.2.1, Tomcat 11.0.30, HikariCP 7.1.0, Jackson 3.1.9, JUnit Jupiter 6.1.3 |

Libraries, each with its reason:

1. `spring-boot-starter-webmvc`: Spring MVC on Tomcat. Jackson 3 streaming does the strict JSON reading and the ordered JSON writing. No data binding.
2. `spring-boot-starter-security`: the filter chain and `StrictHttpFirewall`.
3. `spring-boot-starter-jdbc`: `JdbcClient` and HikariCP. No ORM.
4. `org.postgresql:postgresql` 42.7.15 (managed by Boot).
5. `org.bouncycastle:bcprov-jdk18on` 1.87 provides `SCrypt.generate`, `crypto.modes.XChaCha20Poly1305` and `util.encoders.Base32`. We use the lightweight API only, with no JCA provider registration (that keeps it simple in the native image).
6. `com.eatthepath:java-otp` 1.0.0 (MIT) computes HOTP over a raw `javax.crypto` key. That fits Better Auth's TOTP key, which is the secret's UTF-8 bytes, not a base32 decode. Only its `int` method is used: its string methods format with the default locale, and its string `validateOneTimePassword` parses with `Integer.parseInt`, which takes non-ASCII digits and `+` (both read in the 1.0.0 jar).
7. `jakarta.mail-api` and `org.eclipse.angus:angus-mail` (versions managed by Boot) send SMTP for the contact form and the owner alerts. We set them up by hand, not through `spring.mail.*`.
8. `com.google.zxing:core` 3.5.4 draws the owner scripts' terminal QR code. Only the CLI uses it.
9. `kotlin-stdlib`, plus `kotlin-reflect`, which Spring's Kotlin support needs.

Tests use `spring-boot-test` (`@TestConfiguration`, and through it spring-test's mock request), `junit-jupiter` with `junit-platform-launcher`, and `assertj-core`. Boot's test starter would add Mockito, Hamcrest, JsonPath, XMLUnit and others that no test uses. Gradle plugins: `org.jetbrains.kotlin.jvm` and `org.jetbrains.kotlin.plugin.spring` 2.4.21, `org.springframework.boot` 4.2.1, `org.graalvm.buildtools.native` 1.1.21. The Boot BOM comes in as a Gradle `platform`, so the dependency-management plugin isn't needed. There is no toolchain download plugin: Java 25 must already be installed (locally through mise, in CI through `actions/setup-java`).

The task said JUnit 5. Boot 4.2 manages Jupiter 6.1.3, the next major release of the same Jupiter API, and we use it rather than fight the BOM.

Left out on purpose:
- an ORM;
- Flyway or Liquibase (the repo's own migration ledger stays);
- Hibernate Validator (it doesn't refuse unknown fields, and it is reflective);
- `jackson-module-kotlin`;
- Testcontainers (it publishes ports on every interface);
- Tink (Bouncy Castle covers XChaCha20-Poly1305);
- ICU4J (names are Latin-only, see section 7.4).

Dependency verification: `backend/gradle/verification-metadata.xml`, with `verify-signatures` on, has Gradle check each artifact, plugins included: its PGP signature against keys trusted by full fingerprint, and its sha256 where the metadata lists one. An artifact a trusted key signs gets a sha256 too, from the README recipe's second pass, so when its signature fails to download Gradle checks that instead; a Dependabot update's new artifacts have none until the metadata is regenerated. The public keys are exported to `backend/gradle/verification-keyring.keys` (armored), so verification also works in the Docker build without a key server. An artifact with no signature gets sha256 only, with a written reason. Regenerate the metadata from an empty Gradle home: a warm one hides artifacts that only a fresh resolve asks for (the first CI run and the Docker build found four BOMs that compileKotlin's detached configuration needs).

Fetch retries: `backend/gradle.properties` sets `systemProp.org.gradle.internal.repository.max.tentatives=6` and `systemProp.org.gradle.internal.repository.initial.backoff=2000`, so every backend build (CI's backend jobs and the image, which Vercel builds) gives each dependency or plugin fetch 6 tries, 2 s apart and doubling, about a minute of waits, where Gradle's own are 3 tries, 1 s and 2 s apart. Gradle retries only a reset, refused, timed-out or dropped connection, a 5xx, a 408 or a 429; anything else fails at once, as before, a 404 or a failed DNS lookup among them. These are internal names, not documented options. Gradle 9.9.4 reads them in `ErrorHandlingModuleComponentRepository`, which wraps each repository in every resolve, plugins included; check them on each Gradle update (the `org.gradle.internal.network.retry.*` names reach only publishing). Checked from an empty Gradle home against a local copy of Maven Central that failed chosen requests: the Kotlin plugin's marker POM answering 429 three times, or reset twelve times (HttpClient retries a reset three times within each of Gradle's tries), failed `help` with CI's message before and passes now; a library POM and a library jar answering 429 three times failed `compileKotlin` before and pass now; the marker POM answering 404 every time fails `help` as quickly as before.

Checked on 2026-12-17 with these exact jars on Java 25, against values Better Auth 1.7.30 made with a made-up secret:
- Bouncy Castle `SCrypt` reproduces a stored password hash.
- `XChaCha20Poly1305` decrypts a stored TOTP secret and a stored backup-code list.
- JDK `HmacSHA256` plus standard base64 reproduces a signed session cookie.
- java-otp's `HmacOneTimePasswordGenerator(6)` over the secret's UTF-8 bytes gives Better Auth's codes for counters 0 and 59000000. Counters 14 (`029006`) and 46 (`001403`) pin the leading zeros.
- `Base32` gives the otpauth URI's secret.

Those values become the crypto tests' fixtures.

## 3. Layout

```
backend/                      the Gradle project; its build/ is backend/build, apart from the SPA's build/
  settings.gradle.kts  build.gradle.kts  gradle.properties  .gitignore
  gradle/libs.versions.toml  gradle/verification-metadata.xml  gradle/verification-keyring.keys
  gradle/wrapper/  gradlew  gradlew.bat
  bin/theweb                  sh launcher: serve, health, db:migrate, owner:*
  Dockerfile                  the api service's image (build context: the repo root)
  src/main/kotlin/com/gahyki/theweb/
  src/main/resources/
  src/test/kotlin/            JUnit against a real Postgres
  src/testServer/kotlin/      the Playwright app-host fixture; never in the image
contract/app.json             the landing's pages, the two gate CSPs, the build directory
contract/registration.json    registration codes, statuses, messages, patterns, lengths, roles, the account routes' paths and delete word
contract/github.json          example GitHub answers; tests only, left out of the jar
contract/oidc.json            the sign-in page's #continue= format; tests only, left out of the jar
contract/hrefs.json           app page hrefs both sides take and refuse; tests only, left out of the jar
db/migrations/                same names and ledger; 0005, 0006 and 0007 added
src/contract/                 the TS modules the SPA imports, moved out of server/
```

Packages under `com.gahyki.theweb`:

| Package | What it holds |
| --- | --- |
| root: `Main.kt` | entry point: `serve` (Spring), `health` |
| `config` | `Settings`: every environment variable, read and checked once at start; `MailAddress` |
| `http` | filter chain, firewall handler, route table, header policy, body reader (JSON and form bodies), host and origin guard, client IP, cookie parse and write, error writers |
| `validation` | object schemas, text rules (`ContactText`, and `PersonName` for the account's names), email syntax, exact patterns, IP literals, constant-time compare |
| `json` | strict reader, ordered writer, JavaScript date format |
| `text` | JavaScript's `encodeURIComponent` and `decodeURIComponent`, strict UTF-8 |
| `contract` | `Role`, and `contract/app.json` and `contract/registration.json` read into Kotlin |
| `db` | data source from `DATABASE_URL`, transactions, ids, migrator and ledger, `AccountRows` (writes user, account and twoFactor rows in Better Auth's format) |
| `crypto` | `SecretBox`, `PasswordHash`, `CookieSigner`, `Totp`, `RandomText`, Base32, `SigningKey` (the ID token key) |
| `limits` | per-IP limiter, fixed-window budgets, hourly slots, all in `rateLimit`; the 429 they answer |
| `account` | `AccountResult`, `AccountCheck` (the session read path, by cookie or by session id), `OwnAccountRows` (the account's names, and its self-deletion) |
| `events` | `AuthEvent`, `AuthEventSink` (the interface; `auth`'s `SignInLog` is the implementation) |
| `mail` | `Mailer` (the interface; `site`'s `SiteMailer` sends SMTP), `Alerts` (alert recipient and the 3 s wait) |
| `invites` | `InviteBook` and its data (the interface; `registration`'s `InviteStore` is the implementation) |
| `health` | `GET /api/health` |
| `auth` | sign-in, sign-out, get-session, code checks, sessions, lockout, replay refusal, code budget, the sign-in log, the account's own routes (`AccountRoutes`: its name, its deletion) |
| `registration` | invite store, the three register steps |
| `site` | age, GitHub, contact, `SiteMailer` |
| `gate` | the app host's gate, its files, `/api/me` |
| `oidc` | the OpenID Connect provider: discovery, keys, authorize, token, userinfo, revoke, its rows and the ID token |
| `cli` | owner scripts, `db:migrate`, `settings:check`, `oidc:key`, `oidc:client`, live check, terminal QR |
| `fixture` (testServer source set) | the Playwright app-host fixture, the native smoke run |

No two packages import each other. Each package that serves routes has its own Spring `@Configuration` and registers them as `RouteSpec` beans.

### 3.1 What crosses packages

Types one package implements and another calls:

```kotlin
// events
enum class EventKind { OWN, COUNTED }
data class AuthEvent(
    val path: String,        // the auth path without /api/auth, e.g. "/sign-in/email"
    val status: Int,
    val code: String?,
    val account: Role?,
    val ip: String?,         // ClientIp's value, or null
    val userAgent: String?,  // the raw header; the sink cuts it to 256
    val kind: EventKind,
    val at: Instant,
)
interface AuthEventSink { fun record(event: AuthEvent) }  // returns once the row is written or the write failed; never throws

// mail
data class Mail(val to: String, val subject: String, val text: String, val replyTo: String? = null)  // from is always CONTACT_FROM
enum class SendResult { SENT, FAILED, NOT_CONFIGURED }
interface Mailer { val configured: Boolean; fun send(mail: Mail): SendResult }
// Alerts: send(subject, text) to ALERT_TO, else CONTACT_TO, else contact@gahyki.com;
// waits 3 s at most; returns SENT, FAILED, LATE or NOT_CONFIGURED; logs `Sign-in alert failed.` and
// `Sign-in alert still sending after 3 s.`

// invites
data class CreatedInvite(val email: String, val role: Role, val token: String, val expiresAt: Instant, val replaced: Boolean)
data class OpenInvite(val email: String, val role: Role, val createdAt: Instant, val expiresAt: Instant, val wrongCodes: Int, val started: Boolean)
class OwnerError(message: String) : RuntimeException(message)
interface InviteBook {
    fun create(ownerEmail: String, email: String, role: Role, now: Instant): CreatedInvite  // OwnerError with today's messages
    fun list(now: Instant): List<OpenInvite>                                               // open invites, oldest first
    fun cancel(email: String, now: Instant): Int                                           // invites cancelled; OwnerError when in use
}
```

- **Refusals made before a handler.** The pipeline passes its own guard refusals (403, or HOST_ONLY's 400) and schema refusals (400 `VALIDATION_ERROR`) to the route's `onRefused(Refusal)` callback, with the status, code, parsed body (if any), client IP, user agent and time. The route decides the event's kind and account and records it. Body-shape refusals (415, 413, bad JSON) and the sign-in-off 503 are never logged, as today.
- **Beans are always defined.** No bean may depend on a setting: no `@ConditionalOnProperty`, no `@Profile`, no condition on an environment variable. A choice that depends on settings is made at run time inside the bean, for example a `Mailer` that is either SMTP or not configured, or a `DataSource` that refuses connections while sign-in is off. The reason is the native image: Spring AOT fixes the bean set at build time, where no settings exist ("Closed-World Restrictions" in Spring Boot's reference).
- **The CLI** has no Spring context. owner:invite opens the invite store itself (`InviteStore.open`) on the script's database.
- **Tests** swap in fakes with `@TestConfiguration` and `@Primary`. Bean overriding stays off (Boot's default), so a fake never silently replaces a real bean.
- **Context checks.** Tests start the full app context with no settings and with sign-in settings, and check it holds exactly one sign-in log (`SignInLog`), mailer (`SiteMailer`) and gate (`AppGate`). A missing bean stops the context at start, which the native smoke run also catches.

`Main.kt` starts Spring for `serve`. For `health` it GETs `http://127.0.0.1:$PORT/api/health` and exits 0 or 1, for the image's health check. The owner commands are a separate main class, `com.gahyki.theweb.cli.CliKt`, run from Gradle's `installDist` classpath by `backend/bin/theweb`.

## 4. Request pipeline

Spring Security's `FilterChainProxy` carries the chain. Its defaults are all off: CSRF, form login, HTTP basic, logout, the request cache, anonymous users, sessions (stateless), and the saved security context. Authorization is `anyRequest().permitAll()`, because every refusal needs a route-specific answer and the filters below give it. In order:

0. **Tomcat.**
   - The header block is capped at 16 KiB, the same as Node's default (one pinned property), and at 1000 header lines, as Node's was (Tomcat's default is 100).
   - `encodedSolidusHandling` is set to pass through, so the firewall decides.
   - The characters browsers send unencoded, which Node took, are allowed: ``" < > [ ] ^ ` { | }`` in the path and the query, and `\` in the query.
   - Our error valve replaces Spring Boot's, which wrote Tomcat's HTML page: Tomcat's own error answers have no body and carry the header set in 5.1, plus the gate's headers outside `/api` and wherever Tomcat couldn't read the path.
   - Request lines Tomcat can't parse and paths it won't decode get 400, and so do a transfer coding other than chunked alone and a written HTTP version other than 1.0 or 1.1 (Tomcat's 501 and 505, mapped); a request line or header block over 16 KiB, or more than 1000 header lines, gets 431, as from Node. Tomcat's parser and Node's differ on unusual or malformed framing; section 9, item 29, gives the cases found.
   - Spring's own properties (address, port, header size, virtual threads, error page off) are pinned by a first-precedence property source, so stray `SERVER_*` or `SPRING_*` environment variables can't rebind them. An `EnvironmentPostProcessor` adds it, so it applies during AOT processing as well as at run time. The values that shape beans (virtual threads on, the whitelabel error page off) are constants, so AOT and run time agree. Address, port and header size come from `Settings` at run time.
1. **Firewall.**
   - `StrictHttpFirewall` with the methods GET, HEAD and POST only. Header values may hold tab, space, visible ASCII and the bytes 0x80 to 0xFF, as Node's parser took them: Tomcat reads header bytes as ISO-8859-1, so a UTF-8 `ß` or `€` in a cookie or User-Agent arrives as characters from U+0080 to U+00FF, which the firewall's default rule would refuse as controls.
   - A refused request gets 404 through our handler: the JSON 404 under `/api`, the gate's text 404 with gate headers elsewhere.
   - `OPTIONS *` never reaches it: Tomcat answers that itself (section 9, item 29).
2. **Header policy.**
   - Every answer gets the header set in 5.1.
   - Under `/api` it adds `Cache-Control: no-store` unless the route sets its own.
3. **Route table.**
   - An exact (method, path) match: case-sensitive, no trailing slash, and HEAD wherever GET is allowed.
   - Any other path whose first segment is `api` in any case (`/api`, `/api/…`, `/API/…`) gets 404 `{"error":"Not found."}` with no database call, no budget and no log row, as today.
   - A route that is off counts as absent and gets the same 404, before its body or Host is read. Only OpenID Connect's routes can be off (5.6).
   - Every other path (`/apiary` included) goes to the gate.
4. **Sign-in on or off.** When sign-in is off, the auth and register routes answer 503 `{"error":"Sign-in is not configured."}`.
5. **Body shape** (section 7.1). GET routes and gate paths refuse any body. Form routes take a form body.
6. **Host and origin guard**, POST routes only (section 7.2). HOST_ONLY routes have their Host checked and nothing else.
7. **Cookies.**
   - Parsed with better-call's rules (section 6.6) and checked for their HMAC.
   - A bad signature counts as no cookie.
   - Nothing reaches the database yet.
8. **Handler:** field validation against the route's schema, then budgets and per-IP limits, then the work itself.

Two error families keep today's wire format:

- **api** (Express today): `Content-Type: application/json; charset=utf-8`, body `{"error":…}` plus `code` or `field` where listed.
- **auth** (Better Auth today, everything under `/api/auth/`): `Content-Type: application/json`, body `{"message":…,"code":…}` in that key order. `code` is left out where it is absent today.

OpenID Connect's routes (5.6) answer in the api family's Content-Type, with RFC 6749's body `{"error":…,"error_description":…}`.

An unexpected error in the api family answers 500 `{"error":"Internal server error."}` and logs `Unhandled API error.`. In the auth family it answers 500 with an empty body; owner:check relies on that empty body. Three exceptions keep today's answers: a failure in the sign-in or register budget, or in Better Auth's per-IP limiter on sign-in, the code checks, get-session or the register steps, ran before Better Auth's router today, so it answers the api family's 500 JSON; get-session's failed look-up answers 500 `{"message":"Failed to get session","code":"FAILED_TO_GET_SESSION"}`; and a failed sign-out answers 503 (H17). The account routes also answer their own database failures with 503 (5.3). The gate answers `text/plain; charset=utf-8`.

JSON is written by an ordered writer, never by reflection, so key order is exact. Dates are written the way JavaScript's `Date.toJSON` writes them: `2026-12-17T10:00:00.000Z`, always with milliseconds, in UTC.

## 5. HTTP contract

The existing Playwright suites are the black-box spec. The behaviour below is today's unless section 9 lists a change.

### 5.1 Headers on every answer

These are helmet 9's defaults, in this order:

```
Content-Security-Policy: default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Origin-Agent-Cluster: ?1
Referrer-Policy: no-referrer
Strict-Transport-Security: max-age=31536000; includeSubDomains
X-Content-Type-Options: nosniff
X-DNS-Prefetch-Control: off
X-Download-Options: noopen
X-Frame-Options: SAMEORIGIN
X-Permitted-Cross-Domain-Policies: none
X-XSS-Protection: 0
```

- Kotlin also sends `Permissions-Policy: camera=(), microphone=(), geolocation=()` on every answer. vercel.json used to add it to function answers; it no longer reaches the container (section 12).
- HSTS goes out over http too, as helmet does. Spring's own writer sends it only over https, so we use a static writer.
- No `X-Powered-By`, no `Server`, no COEP.
- Tomcat sends `Date`. owner:check needs it, and a test pins it.
- API JSON answers have no ETag (listed).
- A test pins the 13 headers above, word for word and in this order, on an api answer and a gate answer.

### 5.2 Public routes (every host)

**`GET /api/health`**: 200 `{"status":"ok"}`, `no-store`. No database or SMTP check. It works with no configuration at all.

**`GET /api/age`**
- Unconfigured: 503 `{"error":"Age display is not configured."}`, `no-store`.
- Configured: 200 `{"age":<int>}` (that one key) and `Cache-Control: private, max-age=3600`.
- Age = Y − birth year − (1 if M < birth month, else 0), with Y and M the current year and month in `PROFILE_TIME_ZONE`. So the age changes on the 1st of the birth month, at midnight in that zone.
- Settings in 7.6.

**`GET /api/github`**
- Success: 200 `{"repos":[{"name","description","stars","language","url"}],"contributions":{"total":n,"weeks":[[n,…],…]}|null}` and `Cache-Control: public, max-age=300, s-maxage=1800, stale-while-revalidate=86400`.
- Failure: 502 `{"error":"GitHub data is unavailable right now."}`, `no-store`, and the log line `GitHub snapshot failed.` with the reason.
- Repos come from `GET https://api.github.com/users/<user>/repos?per_page=100&sort=pushed`, with `Accept: application/vnd.github+json`, `User-Agent: gahyki.com`, and `Authorization: Bearer <token>` when `GITHUB_TOKEN` is set.
- Contributions come from the GraphQL query, only when there is a token. A failure there only logs `GitHub contributions fetch failed.` and sets `contributions` to null.
- Repos are shaped as today:
  - Drop entries with `fork === true` (a missing `fork` counts as not a fork).
  - Field defaults: name "", description null, stars 0, language null, url "".
  - Drop entries with an empty name, or a url not starting `https://github.com/`.
  - Stable sort by stars, highest first; keep the first 4.
- Contributions: a week that isn't an object becomes `[]`; a day that isn't an object, or has a count that isn't a non-negative number, becomes 0.
- Cache, per instance:
  - Fresh for 1 hour; one shared refresh in flight.
  - After a failure, 60 s with no upstream call. During that time, serve the stale copy if there is one, else fail.
- New limits on the upstream calls are in section 8.

**`POST /api/contact`**, in this order:
1. Content-Type must be `application/json`, with no parameter but `charset=utf-8` (any case). Otherwise 415 `{"error":"Content-Type must be application/json."}`.
2. Body (7.1):
   - over 10240 bytes: 413 `{"error":"Request body is too large."}`
   - a Content-Encoding other than identity, or a charset other than utf-8: 415 `{"error":"The request could not be read."}`
   - not valid JSON: 400 `{"error":"Request body must be valid JSON."}`
   - an empty body counts as `{}`
3. Host and Origin (7.2). Origin is now required and must be in `APP_ORIGIN`. Otherwise 403 `{"error":"Request origin is not allowed."}`.
4. Rate limit, per instance, in memory:
   - A fixed window from the first hit: `CONTACT_RATE_LIMIT` (5) per `CONTACT_RATE_LIMIT_WINDOW_MS` (900000), keyed on the client IP (IPv6 by /56).
   - Every request that gets this far counts, the refused ones too.
   - Headers on each counted answer: `RateLimit: "5-in-15min"; r=<left>; t=<seconds to reset>` and `RateLimit-Policy: "5-in-15min"; q=5; w=900; pk=:<base64 of the first 12 hex chars of sha256(key)>:`.
   - The name follows express-rate-limit's rule: `Nsec`, `Nmin`, `Nhr`/`Nhrs`, `Nday`/`Ndays`, with fractions shown.
   - Over the limit: 429 `{"error":"Too many messages. Please try again later."}` plus `Retry-After: <seconds, rounded up>`.
5. Validation (7.4), which also counts against the limit:
   - 400 `{"error":<msg>,"field":"name"|"email"|"message"}` when a field fails its character rule, checking name, then email, then message.
   - Otherwise 400 `{"error":"Please check the contact form fields."}`.
6. SMTP not configured: 503 `{"error":"Contact delivery is not configured yet."}`.
7. Send, waited for:
   - 202 `{"status":"accepted"}`;
   - a failure gives 502 `{"error":"Message delivery failed. Please try again later."}` and logs `Contact message delivery failed.`.
   - The mail: from `CONTACT_FROM`, to `CONTACT_TO` (default `contact@gahyki.com`), reply-to the sender's parsed address, subject `New message from your personal website`, text `From: <name>\nEmail: <email>\n\n<message>`.

All of these carry `Cache-Control: no-store`.

### 5.3 `/api/auth/*`

There are exactly ten routes. Anything else under `/api/auth`, including other methods, case changes, a trailing slash or percent-encoding, gets the JSON 404 from the route table, with no database call.

| Method | Path |
| --- | --- |
| POST | `/api/auth/sign-in/email` |
| POST | `/api/auth/sign-out` |
| GET | `/api/auth/get-session` |
| POST | `/api/auth/two-factor/verify-totp` |
| POST | `/api/auth/two-factor/verify-backup-code` |
| POST | `/api/auth/register/check` |
| POST | `/api/auth/register/start` |
| POST | `/api/auth/register/finish` |
| POST | `/api/auth/account/name` |
| POST | `/api/auth/account/delete` |

Order for the POST routes:
1. route table;
2. sign-in on;
3. body shape: 415 `{"error":"Content-Type must be application/json."}`, 413, 400 bad JSON, 415 read. These keep today's api-family bodies, because Express answers them today.
4. guard: 403 `CROSS_SITE_NAVIGATION_LOGIN_BLOCKED`, `MISSING_OR_NULL_ORIGIN`, `INVALID_ORIGIN`;
5. schema: 400 `VALIDATION_ERROR`;
6. global budget (sign-in and register; the code routes take theirs later, see verify-totp);
7. per-IP limit;
8. the handler.

On the two code routes, the signed `two_factor` cookie is checked between 5 and 7, so a request without one never reaches the database. On the two account routes, the account check (5.4) comes there instead, so a request without a validly signed session cookie never does either.

Validation, budgets and limits all come after the guard. So refused requests spend no budget and write no limit row (listed).

Validation messages keep Better Auth's shape: `{"message":"[body.<field>] <reason>","code":"VALIDATION_ERROR"}`. They name the field, never the value. An unknown key gives `[body] Unrecognized key`, without the key's name. A body that isn't an object gives `[body] Invalid input: expected object, received array`.

Budgets and limits (keys and storage in section 6.9):
- Global sign-in budget: 20 a minute and 40 an hour, on `/sign-in/email`.
- Global register budget: 10 a minute and 30 an hour, shared by the three steps.
- New code-check budget: 10 a minute and 60 an hour, shared by both code paths (section 8, H14).
- Refusal: 429 `{"message":"Too many requests. Please try again later."}` with `X-Retry-After: <seconds>`. A budget refusal makes no per-IP row. The sign-in and register budgets' 429 is in Express's type (`application/json; charset=utf-8`), as Express answered it today; the code-check budget's and the per-IP limits' are Better Auth's `application/json`.
- Per IP: `/sign-in/email` 3 per 10 s, each `/two-factor/*` path 3 per 10 s, each register step 5 per 60 s, `get-session`, `sign-out`, `account/name` and `account/delete` 100 per 10 s. Same 429 body and header.

**Cookies.**
- The prefix is `__Secure-` when `BETTER_AUTH_URL` is https, otherwise none.
- Names: `<prefix>better-auth.session_token`, `.two_factor`, `.session_data` (only ever expired), `.dont_remember` (only ever expired).
- Attributes, in this order: `name=value; Max-Age=N; Path=/; HttpOnly; Secure; SameSite=Lax`.
  - `Secure` only with the prefix.
  - No `Domain` and no `Expires`.
  - `session_token` has Max-Age 86400, `two_factor` 600.
  - An expired cookie is `name=; Max-Age=0; …`.
- Signing (section 6.6).

**`POST /api/auth/sign-in/email`**
1. Body `{email, password}`; any other key gives VALIDATION_ERROR.
   - A non-string field gives VALIDATION_ERROR.
   - An email that fails the account email rule in 7.3 (zod's, as today), used as sent and not trimmed, gives 400 `{"message":"Invalid email","code":"INVALID_EMAIL"}`. Sign-in never applies the stricter rule for new emails, so every account Better Auth let sign in still can.
   - A password over 128 UTF-16 units gives 400 `{"message":"Password too long","code":"PASSWORD_TOO_LONG"}`. There is no minimum at sign-in.
2. Sign-in budget, then the per-IP limit.
3. Look up the user by `lower(email)` (ASCII, so NFC changes nothing) and its credential account. If either is missing, still hash a dummy password, then 401 `{"message":"Invalid email or password","code":"INVALID_EMAIL_OR_PASSWORD"}`. A wrong password gives the same 401.
4. A right password first deletes the session row named by a validly signed session cookie on the request, since the answer expires that cookie (listed). A wrong password ends nothing. A right password never makes a session (listed). It makes a pending sign-in:
   - verification rows `2fa-<20 chars>` (value: the user id) and `2fa-attempts-2fa-<20 chars>` (value `"0"`), both expiring in 600 s;
   - 200 `{"twoFactorRedirect":true,"twoFactorMethods":["totp"]}`, or `[]` when there is no verified twoFactor row;
   - Set-Cookie: expired `session_token`, expired `session_data`, then the signed `two_factor` with Max-Age 600.

**`POST /api/auth/two-factor/verify-totp`**
1. Body `{code}`, with `code` matching `^[0-9]{6}$`. Anything else gives VALIDATION_ERROR and uses no try (listed).
2. No validly signed `two_factor` cookie: 401 `{"message":"Invalid two factor cookie","code":"INVALID_TWO_FACTOR_COOKIE"}`, with no database call and no limit row (H15). Today's Express shortcut also answers this before any database call: when the request names neither the session nor the two-factor cookie, the 401 is in Express's type, as the shortcut sent it, otherwise in `application/json`. A session cookie on the request is ignored (listed).
3. Per-IP limit.
4. The cookie's unexpired pending row, and the user. If either is missing: the same 401.
5. A twoFactor row with `verified` not false. Otherwise 400 `{"message":"TOTP not enabled","code":"TOTP_NOT_ENABLED"}`.
6. Locked (`lockedUntil` after now): 429 `{"message":"Too many failed verification attempts. Your account is temporarily locked. Please try again later.","code":"ACCOUNT_TEMPORARILY_LOCKED"}`, with no `X-Retry-After`. No try is used.
7. Decrypt the secret. If that fails: answer 500 with an empty body and log one line chosen by role (6.4). Nothing is counted: no try, no account slot, no budget slot. Better Auth also never counts a decrypt failure as a wrong code (it restores the try and skips `recordTwoFactorFailure`).
8. The pending sign-in's try, out of 5. With none left: consume the pending row, expire `two_factor`, and answer 400 `{"message":"Too many attempts. Please request a new code.","code":"TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"}`.
9. Code-check budget (H14). Its 429 gives the try back.
10. The account's slot (H13). It is always taken while `lockedUntil` is null: a count of 10 or more with no lock isn't a lock, so the next check is taken and, if wrong, sets the 15-minute lock, as Better Auth does. If it is refused, give the try back and answer the 429 in step 6.
11. Check the code: counters T−1, T and T+1, each compared in constant time, and the matched counter must be after `lastAcceptedStep` (H12).
    - Wrong or used before: re-arm the try with count+1. The account's count stays taken; at 10 the lock is already set. Answer 401 `{"message":"Invalid code","code":"INVALID_CODE"}`.
    - Right: record the step, reset the count and the lock, give the code-check budget slot back, and consume the pending row (if it is gone or names another user, expire `two_factor` and answer 401 INVALID_TWO_FACTOR_COOKIE). Then create a session with `twoFactorVerified` true. Code checks never touch other sessions.
    - The right answer is 200 `{"user":{name,email,emailVerified,image,createdAt,updatedAt,twoFactorEnabled,role,id}}`, with `image` null. The session token is no longer in the body (listed). Set-Cookie: `session_token` with Max-Age 86400, and expired `two_factor`.

**`POST /api/auth/two-factor/verify-backup-code`**
- Same steps as verify-totp, the cookie check before the per-IP limit and the decrypt before any count included, with these differences:
  - `code` must match `^[A-Za-z0-9]{5}-[A-Za-z0-9]{5}$`.
  - A missing twoFactor row gives 400 `{"message":"Backup codes aren't enabled","code":"BACKUP_CODES_NOT_ENABLED"}`; there is no `verified` check.
  - Step 7 decrypts the backup-code list.
  - The code is compared in constant time with every stored code (H10).
  - Wrong: 401 `{"message":"Invalid backup code","code":"INVALID_BACKUP_CODE"}`.
- Right:
  - Write the remaining codes, freshly encrypted, with `UPDATE … WHERE id = ? AND "backupCodes" = <old ciphertext>`.
  - If no row changed: 409 `{"message":"Failed to verify backup code. Please try again."}`, with no code and the try not given back.
  - Otherwise reset the count and continue as verify-totp. Backup codes don't touch `lastAcceptedStep`.

**`GET /api/auth/get-session`**
- No `session_token` cookie named at all (read as Express's `hasAuthCookie` read it): 200 `null` in Express's type, with no `Pragma` and no database call, as the Express shortcut answered.
- A cookie that isn't validly signed: 200 `null` in `application/json` with `Pragma: no-cache`, and no database call.
- Otherwise the per-IP limit (its 429 carries no `Pragma`), then the lookup; every answer from here carries `Pragma: no-cache`:
  - Valid (now ≤ `expiresAt`): 200 `{"session":{expiresAt,createdAt,updatedAt,ipAddress,userAgent,userId,twoFactorVerified,id},"user":{…}}`, the user as verify-totp's, `image` included.
  - Gone or expired: delete the row, answer 200 `null`, and expire `session_token`, `session_data` and `dont_remember`.
  - A failed look-up: 500 `{"message":"Failed to get session","code":"FAILED_TO_GET_SESSION"}`.
- Sessions are never extended. The query string is ignored.

**`POST /api/auth/sign-out`**
- The guard applies.
- No `session_token` cookie named at all: 200 `{"success":true}` in Express's type, with no Set-Cookie, as the Express shortcut answered.
- A cookie that isn't validly signed: 200 `{"success":true}`, and the three cookies expired, as Better Auth does.
- Otherwise the per-IP limit, then delete the row:
  - If the delete fails: 503 `{"message":"Sign-out failed. Try again.","code":"SIGN_OUT_FAILED"}` (listed).
  - Otherwise 200 `{"success":true}`, and the three cookies expired.

**`POST /api/auth/register/check | start | finish`**
- Bodies: `{token}` for check, `{token, firstName, lastName}` for start and `{token, password, code, firstName, lastName}` for finish. Each name takes the account routes' name rule (below). Token matches `^[A-Za-z0-9]{32}$`, code `^[0-9]{6}$`, password is a string of at most 1024 UTF-16 units (a loose cap before the invite is read; 129 to 1024 still get the step's PASSWORD_TOO_LONG in today's order) holding no control character (C0 or C1, tab included), unpaired surrogate or U+FFFD (H9).
- Success bodies:
  - check: `{email}`
  - start: `{totpURI}`
  - finish: `{email, role, backupCodes:[10 codes]}`
- Answers never set a cookie and always carry `no-store`.
- Refusals are `{message,code}` (that key order, as today):

| Code | Status | Message |
| --- | --- | --- |
| `INVALID_INVITE` | 401 | `This invite isn't valid. It may have expired, been used or been cancelled. If you haven't registered, ask for a new invite.` |
| `INVITE_BUSY` | 409 | `This invite is busy in another tab. Try again.` |
| `SETUP_NOT_STARTED` | 400 | `Start the setup again.` |
| `INVALID_SETUP_CODE` | 401 | `Wrong code.` |
| `TOO_MANY_SETUP_CODES` | 403 | `Too many wrong codes. This invite has ended. Ask for a new invite.` |
| `PASSWORD_TOO_SHORT` | 400 | `Password too short` |
| `PASSWORD_TOO_LONG` | 400 | `Password too long` |
| `REGISTRATION_FAILED` | 500 | `Registration failed. Try again.` |

- `ALREADY_REGISTERED` is no longer sent. An invite whose email already has an account answers `INVALID_INVITE` (listed, H11).
- The step logic is the TypeScript backend's:
  - open the invite;
  - start replaces the setup and keeps `wrongCodes` and `expiresAt`;
  - finish checks SETUP_NOT_STARTED before the password length;
  - the 5th wrong code ends the invite;
  - the password is hashed only after a right code;
  - the user, account and twoFactor rows are written in one transaction;
  - a unique-email race answers `INVALID_INVITE`;
  - any other failure rolls back and answers REGISTRATION_FAILED.
- New:
  - the finish code's step is stored as `lastAcceptedStep`;
  - start and finish need the first and last name, which the schema checks, so a bad one is refused before any setup; finish stores them, normalized, on the new user;
  - a new password over 1024 UTF-16 units, or with a control character, an unpaired surrogate or U+FFFD, gives VALIDATION_ERROR before the invite is read (H9);
  - a failed register budget or per-IP limit answers Express's 500 JSON, as today.
- The otpauth URI is `otpauth://totp/Gahyki:<encodeURIComponent(email)>?secret=<base32, no padding>&issuer=Gahyki&digits=6&period=30`. Encode the email the way JavaScript's `encodeURIComponent` does, not with Java's `URLEncoder`.

**`POST /api/auth/account/name | delete`** (new)
- The signed-in account's own routes. Bodies: `{firstName, lastName}` for name, `{confirm}` for delete, with `confirm` matching `^delete$`. Both paths and the word come from `contract/registration.json`.
- Each name is a string of at most 1024 UTF-16 units (a loose cap), then the contact form's name rule (7.4), and is stored as that rule leaves it. Its refusals name the field and the rule, never the value: `Too small: expected string to have >=1 characters` (nothing left after the trim), `Invalid string: must hold only Latin letters, numbers and basic punctuation`, and `Too big: expected string to have <=100 characters`.
- After the body: the account check (5.4), then the per-IP limit. The check's refusals answer as `/api/me`'s do, in the api family, so without a validly signed session cookie both routes answer 401 `{"error":"Sign in to continue.","code":"signed_out"}` with no database call (H15).
- Each acts only on the account and session the check found, never on an id in the body (H1), and each write is keyed to that session as well as the user (H37): a session or account that ended in between changes nothing and gets the same 401.
- A failed write, or a failed per-IP limit, answers the route's 503 and logs its line with the user id alone, never the email or a name.
- **name**, for any role, the owner's included: `update "user" set "firstName" = ?, "lastName" = ?, "updatedAt" = ?` for that user while the session exists, then 200 `{"firstName","lastName"}` as stored. Its 503 is `{"message":"Saving failed. Try again.","code":"SAVE_FAILED"}`, logged as `Saving the name failed.`. It isn't in the sign-in log, as sign-out isn't.
- **delete**:
  - The owner gets 403 `{"message":"The owner account can't be deleted here.","code":"OWNER_CANNOT_DELETE"}`, after the account check and the limit.
  - Otherwise one `delete from "user" … returning` of that user, only while its role is `member` or `premium` and the session exists, so the owner's row is never touched whatever the handler checked. Postgres takes the sessions, the credential account and the twoFactor row with it, and with them what the sessions gave apps (5.6), so an app such as the Archive signs the person out within 5 minutes. `verification`, `rateLimit` and `authEvent` rows stay, so a pending sign-in's rows stay until they end, and it can't finish.
  - 200 `{"success":true}`, with the three cookies expired as on sign-out.
  - Once the row is gone, one warning line, `Account deleted in Settings. <user id> (<role>)`, with no email and no name. No mail goes to the owner.
  - Its 503 is `{"message":"Deleting the account failed. Try again.","code":"DELETE_FAILED"}`, logged as `Deleting the account failed.`, with no cookie; the account and the session stay.
  - The sign-in log, under `/account/delete`: a 200 gets its own row with the account's role. Every other answer is counted: guard, schema and account-check refusals with no account; the 429, `OWNER_CANNOT_DELETE`, `DELETE_FAILED` and a session that ended before the delete (`signed_out`) with the account's role. A well-formed, same-origin request without a validly signed session cookie writes no row.

**The sign-in log** (table `authEvent`) and owner alerts keep today's rules, with the changes listed in section 9:
- Which answers get their own row and which add to a counted row. A sign-in/email answer gets its own row only once it has spent the sign-in budget, and never a 429; every refusal before the budget (the 403 origin codes, `VALIDATION_ERROR`, `INVALID_EMAIL`, `PASSWORD_TOO_LONG`) adds to a counted row. A code check gets its own row when it is a 200 or used a try, and an account deletion when it is a 200.
- Counted buckets `<ip /64>|<path>|<status>|<code>|<account>|<hour>`, at most 50 new ones an hour, then shared `*|…` rows.
- The `account` rule.
- `ipAddress` cut to 64 chars and `userAgent` to 256.
- Prune after 90 days, once an hour.
- The answer waits for the row, plus up to 3 s for an alert.
- Alert texts are today's: `Owner sign-in` (TOTP and backup variants), `Wrong sign-in code` (one an hour; the slot is given back if the send fails), `New member registered`, `New premium account registered`. The exceptions: `Wrong sign-in code` now says "It only gets that far after a correct password.", where it said "... or with a live session."; and the registration alerts add the name the client sent, on a `Name (sent by the client):` line before `IP:`.
- Exact console lines: `Sign-in log write failed.`, `Sign-in alert claim failed.`, `Sign-in alert failed.`, `Sign-in alert still sending after 3 s.`, `Sign-in log prune failed.`, and the new `Sign-in: BETTER_AUTH_SECRET can read this account's TOTP secret but not its backup codes.`, logged when only the backup-code list is unreadable.
- `CODE_BUDGET` is a new counted code. Code-path refusals of requests naming neither cookie (a bad body or Origin) are newly logged as counted rows, and code-path `VALIDATION_ERROR` rows now carry no account (the guard and schema refusals come before the pending sign-in is read).

### 5.4 `GET /api/me`

The account check, shared with the gate:
- No valid session cookie: signed out, with no database call.
- Lookup failure: unavailable, logged as `Session check failed.`.
- No row, or expired: signed out.
- Role, checked before two-factor: `owner` counts only with the email equal to `AUTH_OWNER_EMAIL`; `member` and `premium` only with any other email; anything else is not allowed, logged as `Sign-in refused: account not allowed.` with the user id.
- `twoFactorEnabled` must be true and `twoFactorVerified` must be true.

Answers:
- 200 `{"email","role","firstName","lastName","menu":[{"href":"https://archive.gahyki.com/api/auth/sign-in","label":"Archive","description":"A small drive for your files."}]}`, with each name a string, or null until the account sets it, and the menu filtered by role from `contract/app.json` (its app pages, 5.5): today that card for the owner and premium accounts, and `[]` for a member.
- 401 `{"error":"Sign in to continue.","code":"signed_out"}`
- 403 `{"error":"This account is not allowed here.","code":"not_allowed"}`
- 403 `{"error":"Two-factor sign-in is required.","code":"two_factor_required"}`
- 503 `{"error":"Sign-in is not configured.","code":"not_configured"}`
- 503 `{"error":"Sign-in is temporarily unavailable.","code":"unavailable"}`

The names are a read of their own after the check, which the gate doesn't make, so the gate works on a database without them (section 10). If that read fails, `/api/me` answers the 503 `unavailable` and logs `Name read failed.` with the user id.

`/api/me` never uses the per-IP limiter and never sets a cookie.

### 5.5 The gate (every path outside `/api`)

On Vercel only the app host's paths reach it.

Every gate answer has:
- `Content-Security-Policy` = the gate CSP from `contract/app.json`, except the landing's, which uses the site CSP;
- `X-Robots-Tag: noindex`;
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`;
- `Cache-Control: no-store`;
- the 5.1 set.

The steps, in order:
1. A method other than GET or HEAD, or the path `/sign-in`: 404 `Not found.`. A request with a body: 400 `Bad request.` (listed).
2. The account check. Not configured or unavailable: 503 `Sign-in is unavailable.`. Any other refusal: 302 `Location: /sign-in` with an empty body, `Content-Length: 0` and no Content-Type. Signed out, every path gets that same 302, so no page's existence leaks.
3. Signed in, only `/`, checked on the path as sent, before any decoding, goes on, for every account. Everything else gets 404 `Not found.`: `/sandbox` and `/sandbox-assets/*` too, since the sandbox went (section 9, item 50).
4. The landing is `dist/index.html` (relative to the working directory), held in memory. No request path ever becomes a file path.
   - It is loaded when it is first needed, and loaded again when it changes (size or modification time, checked on each gate request). So the Playwright fixture can start before the app-host build exists. In the container the file never changes, so it loads once.
   - Missing, or a symbolic link: 503 `The app isn't built.`.
   - The answer carries `text/html; charset=utf-8`, plus a strong ETag and `Last-Modified`.
   - `If-None-Match` and `If-Modified-Since` give 304, still with `no-store`. Range requests are ignored (listed).
   - The query string is ignored.

The Host and `X-Forwarded-Host` headers never change the gate's decision (a pinned test).

**App pages** (`appPages` in `contract/app.json`) are the landing's cards, which `/api/me` sends by role (5.4); the gate serves none of them. Each has a title of at most 16 characters, a line of at most 32, its lowest role and an `href`, which is one of:
- a path on the app host, `/[a-z][a-z0-9-]*`, not one of the site's paths. There is none today, and one needs its page served first: a test opens each such path as the owner.
- another app's address on its own host: `https://`, one name (lowercase letters, digits and inner `-`) that isn't `app` or `www`, then `.gahyki.com`, then a path of `/`-separated parts of letters, digits, `.`, `_`, `~` and `-`, none empty and none starting with `.`, with at most a closing `/`, and no user, port, query or fragment.

The server won't start with any other `href`, and the SPA drops a menu item with one, by the same two rules. `contract/hrefs.json` lists the ones both sides' tests take and refuse. Today the one page is the Archive's sign-in start, `https://archive.gahyki.com/api/auth/sign-in`, for premium accounts and the owner. Every card is a plain link in the same tab, with `rel="noopener"`, and with no card the Apps show one line, "No apps for your account yet.".

### 5.6 `/api/oauth2/*`: OpenID Connect

New. TheWeb signs people in to the owner's own apps: an app sends the browser to authorize, TheWeb's own sign-in runs if needed, the browser goes back to the app with a code, and the app's server trades the code for tokens. Clients are confidential server-side web apps only (client_secret_basic and PKCE S256), all first-party, so there is no consent screen, no CORS, no end-session route and no public client.

- **Issuer:** `BETTER_AUTH_URL` plus `/api/oauth2` (production: `https://app.gahyki.com/api/oauth2`). Every URL the routes give is built from it, never from `Host`.
- **On or off:** on only while both settings (7.6) are good and sign-in is on. While off, each route answers exactly as an unknown `/api` path, the JSON 404, before its body or Host is read. The route beans always exist (section 3.1); the check runs on each request.
- **On Vercel** only the app host reaches them (section 12).

| Method | Path | Guard | Body |
| --- | --- | --- | --- |
| GET | `/api/oauth2/.well-known/openid-configuration` | none | none |
| GET | `/api/oauth2/jwks` | none | none |
| GET | `/api/oauth2/authorize` | none | none (the query) |
| POST | `/api/oauth2/token` | HOST_ONLY | form |
| GET | `/api/oauth2/userinfo` | none | none (a Bearer header) |
| POST | `/api/oauth2/revoke` | HOST_ONLY | form |

HEAD works wherever GET does, except on authorize, where it is 404 and makes no code. Every answer carries the api defaults, `no-store` included.

**Discovery and JWKS** read no database and use no limit.
- Discovery: `issuer`, the five endpoints, `response_types_supported` `["code"]`, `response_modes_supported` `["query"]`, `grant_types_supported` `["authorization_code","refresh_token"]`, `subject_types_supported` `["public"]`, `id_token_signing_alg_values_supported` `["RS256"]`, `scopes_supported` `["openid","email","profile"]`, client_secret_basic as the only auth method for token and revoke, `code_challenge_methods_supported` `["S256"]`, `claims_supported`, `authorization_response_iss_parameter_supported` true, and `request_parameter_supported` and `request_uri_parameter_supported` false.
- JWKS: `{"keys":[{"kty":"RSA","use":"sig","alg":"RS256","kid":…,"n":…,"e":…}]}`. `n` and `e` are base64url with no padding and no leading zero byte; `kid` is the key's RFC 7638 thumbprint.

**`GET /api/oauth2/authorize`**
1. The raw query, read by the form rules (7.1): at most 4096 characters, a repeated parameter refused, unknown ones ignored.
2. An unreadable query, an unknown `client_id`, or a `redirect_uri` that isn't exactly one of the client's gets 400 `text/plain` `This sign-in request isn't valid.`, and is never redirected to.
3. Every other refusal is a 302 to the `redirect_uri` with `error`, the `state` when it is valid, and `iss` (RFC 9207). In this order:
   - `response_type` missing: `invalid_request`; not `code`: `unsupported_response_type`;
   - `request`: `request_not_supported`; `request_uri`: `request_uri_not_supported`; `registration`: `registration_not_supported`; a `response_mode` other than `query`: `invalid_request`;
   - `state` missing, or not 1 to 512 characters from `!` to `~`: `invalid_request`;
   - `scope` missing, malformed, or without `openid`: `invalid_scope`. Unknown scopes are dropped, so the grant is `openid`, then `email` and `profile` when asked for, in that order (`openid email profile` at most);
   - `nonce` as `state`; `code_challenge_method` other than `S256`; `code_challenge` not 43 to 128 unreserved characters; any `max_age`: `invalid_request`;
   - `prompt`: absent or `none` go on; `login` gives `login_required`, `consent` `consent_required`, `select_account` `account_selection_required`; an unknown value, or `none` with another, `invalid_request`.
4. The account check of 5.4, by cookie:
   - Signed out, or two-factor not done: with `prompt=none`, `login_required`. Otherwise a 302 to the relative `/sign-in#continue=<request>`, where `<request>` is rebuilt from the checked parameters alone, in a fixed order (`response_type`, `client_id`, `redirect_uri`, the granted `scope`, `state`, `nonce`, `code_challenge`, `code_challenge_method`; never `prompt`), each value percent-encoded with only RFC 3986's unreserved characters left as they are. It is never the raw query. Over 6144 characters: `invalid_request`.
   - An account the role rule refuses: `access_denied`.
   - Unavailable: `temporarily_unavailable`.
5. Signed in and admitted: the per-IP limit (10 per 10 s), then a code (32 random bytes, base64url, valid 60 s) bound to the client, redirect URI, scope, nonce, challenge, user and session, and a new token family. 302 to the `redirect_uri` with `code`, `state` and `iss`; a redirect URI that holds a query gets them after `&`. The code's own sign-in log row is written here.
6. A database failure, or the limit: `temporarily_unavailable`.

**The sign-in page's detour.** On the app host, `/sign-in` takes a `#continue=` fragment as it loads, before an invite's: only the exact form authorize writes (the eight parameters in that order, each value unreserved characters or `%XX` in upper case, at most 6144 characters). It holds it in memory and takes it out of the address bar and the history entry. Once an account is signed in, after a sign-in or because the page found a session when it loaded, the page goes to `/api/oauth2/authorize?<request>` in place of the landing, and authorize checks it all again. It shows `Signed in. Going back to the app…` while the browser leaves, and drops the request first: its history entry becomes the landing's, so coming back to it, even to a page the browser kept, shows the landing. A fragment that names `continue` but isn't authorize's form shows `This app's sign-in request isn't valid. Go back to the app and sign in from there again.` after the sign-in, in place of the landing. The path is fixed and on this host, so the fragment can't send the browser anywhere else.

**Client authentication** comes first on token and revoke: `Authorization: Basic` only (client_secret_basic). The id and secret are form-url-decoded (RFC 6749 section 2.3.1), the secret's SHA-256 is compared in constant time with each of the client's hashes, and a `client_id` in the body must equal the Basic id.
- A failure is 401 `invalid_client`, `Client authentication failed.`, with `WWW-Authenticate: Basic realm="oauth2"` only when the request sent Basic, so a cross-site form never makes a browser ask. Failures count against the caller's IP: 10 a minute for token and revoke together.
- An authenticated client's calls count against that client alone, per route, never against an IP, so no one else can use up its allowance; there is no budget shared by clients.
- `client_secret` in the body next to good Basic credentials: 400 `invalid_request`.

**`POST /api/oauth2/token`** answers carry `Pragma: no-cache` too.
- `grant_type` missing: `invalid_request`; neither `authorization_code` nor `refresh_token`: `unsupported_grant_type`.
- **Both grants** start their transaction by locking the grant's user row, then its session row, `for key share`, the order a delete of the user takes them: each delete of a user, `owner:reset`'s and an account's own deletion (5.3) too, names only the user row and leaves the rest to its cascades. A sign-out, `owner:sign-out`, `owner:reset`, a member removal or an account deleting itself at the same moment then waits for the grant and deletes what it issued, rather than deadlocking with it, whatever order the delete's cascades reach the three tables in. `for key share` holds back only deletes.
- **`authorization_code`:** `code`, `redirect_uri` and `code_verifier` (43 to 128 unreserved characters) are required. The code is used once: one `update … set "usedAt" … where "codeHash" = ? and "clientId" = <this client> and "usedAt" is null and "expiresAt" > now returning …`. A wrong `redirect_uri` or verifier (S256, compared in constant time) uses it up all the same. Another client's code is `invalid_grant` and changes nothing. A second use of this client's code revokes what the first one issued. Then the session is checked afresh (5.4's rule, by its id); an account no longer admitted is `invalid_grant`. The claims come from that check, and with the `profile` scope from a read of the account's names next, in the same transaction (H38); a failed read answers 503 and leaves the code unused. Without `profile` the names are never read.
- **`refresh_token`:** in one transaction the token's family is locked and the token read by its hash and this client. In this order:
  - another client's, a revoked or an expired one, or one whose session is gone: `invalid_grant`, nothing changed;
  - the newest-used-token rule (H34): if a token of a later generation in the family has been used, this one is a copy, the whole family is revoked (refresh rows get `revokedAt`, access rows are deleted) and the answer is `invalid_grant`, whatever `scope` says;
  - `scope`, if sent, must be the granted scope (compared as a set), else `invalid_scope` with nothing changed;
  - a session no longer admitted (5.4's rule): `invalid_grant`, nothing changed;
  - otherwise (it is the newest, or every newer one went unused, as when an answer was lost) it is marked used, and a new refresh token of the next generation and a new access token are issued.
- **Two holders of one refresh token** who take turns aren't caught, since each turn presents the newest one: that is the cost of letting a lost answer through. Every client is confidential, so a copied refresh token is of no use without the client's secret, and a family ends with its session, at most 24 hours after the sign-in.
- The answer: `{"access_token","token_type":"Bearer","expires_in":600,"refresh_token","scope"}`, plus `id_token` for the code grant only.
- Tokens are 32 random bytes, base64url, stored only as base64url(SHA-256(prefix + token)), with the prefixes `oidc-code:`, `oidc-refresh:` and `oidc-access:`. An access token lives 600 s; a refresh token until its TheWeb session's `expiresAt`. Each is tied to its session and user, and goes with them (section 10).
- **The ID token:** compact JWS, header exactly `{"alg":"RS256","kid":<kid>,"typ":"JWT"}`, signed SHA256withRSA by the JDK. Claims, in order: `iss`, `sub` (the user id), `aud` (the client id, a string), `iat`, `exp` (`iat` + 300), `auth_time` (when the session was made), `nonce`, then `email` and `email_verified` with the `email` scope, then `given_name` and `family_name` (the account's first and last name) with the `profile` scope once the account has set both, then `role` (`owner`, `premium` or `member`). Times are epoch seconds. `email_verified` is true for every admitted account: the owner's email is `AUTH_OWNER_EMAIL`, and an invited account's is the one its invite named, which never changes. Apps must still key accounts on `sub`, never on the email or the names, which are for display only.

**`GET /api/oauth2/userinfo`** takes a Bearer access token in the header alone. A live one's session is read afresh, and with the `profile` scope the account's names: `{"sub","email","email_verified","given_name","family_name","role"}`, the email fields only with the `email` scope and the names only with `profile` once both are set, so a role or name change shows at once. A missing, unknown or expired token, or one whose session ended or is no longer admitted, is 401 `invalid_token` with `WWW-Authenticate: Bearer error="invalid_token"`. Unknown tokens count against the caller's IP, live ones against their client.

**`POST /api/oauth2/revoke`** (RFC 7009) needs `token`, a refresh or an access token; `token_type_hint` is ignored. One of this client's revokes its whole family, as above, in one transaction that first locks the token's user row, then its session row, as the grants do. An unknown or malformed token gets 200 too. Another client's is refused with 400 `invalid_request`, `The token was issued to another client.`, and changes nothing. A 200 has an empty body.

**Limits** (keys in 6.9): authorize 10 codes per 10 s per IP; failed client authentication 10 a minute per IP; unknown access tokens at userinfo 10 a minute per IP; per client, each route on its own, per clock minute: token 120, userinfo 120, revoke 60, so a refused app gets through again when the minute ends. A refusal is 429 `{"error":"temporarily_unavailable","error_description":"Too many requests. Please try again later."}` with `Retry-After`; at authorize, the `temporarily_unavailable` redirect.

**Failures:** at token, userinfo and revoke, a database failure answers 503 `{"error":"temporarily_unavailable","error_description":"Sign-in is temporarily unavailable."}` and logs `OpenID Connect token failed.` (or `revoke`, `userinfo`) with the error's first line; a failed session check logs `Session check failed.` instead. At authorize it logs `OpenID Connect authorize failed.` and sends the browser back with `temporarily_unavailable` (step 6). Codes, tokens, secrets, the key, `state`, `nonce` and the verifier are never logged.

**The sign-in log:**
- The path is `/oauth2/<endpoint>`, plus `?client_id=<id>` once the client is known (authenticated, or read from the access token).
- Each code authorize issues gets its own row: 302, no code, the account's role.
- Refusals at token, userinfo and revoke add to counted rows, with their OAuth error codes. HOST_ONLY's Host refusal is one too (`/oauth2/token` or `/oauth2/revoke`, 400 `invalid_request`). The body-shape refusals (415, 413, a malformed form) are not logged, as on the other routes.
- Successful token, refresh, userinfo and revoke answers write no row, and no OAuth answer sends an owner alert.

**Pruning:** on the code, refresh and revoke paths, at most once a minute per instance, rows past their `expiresAt` are deleted (codes an hour later, so a late second use still revokes). A failure logs `OpenID Connect prune failed.` and fails nothing else.

## 6. Compatibility with Better Auth's stored data

Each format below was read in Better Auth 1.7.30's source and checked against values it made (section 2).

### 6.1 Passwords (`account.password`, `providerId` = `credential`, `accountId` = the user id)

- Stored as `<salt>:<key>`. The salt is 32 lowercase hex characters (16 random bytes). The key is 128 lowercase hex characters.
- key = scrypt(P = UTF-8 of NFKC(password), S = the ASCII bytes of the 32-character hex salt string, not the decoded bytes, N = 16384, r = 16, p = 1, dkLen = 64).
- Verify by splitting on `:` and taking the first two parts; a missing part is a failure. Compare the hex strings in constant time; unequal lengths are false.
- UTF-8 must match Node's: an unpaired surrogate becomes `EF BF BD`. Java's default `getBytes` writes `?` instead, so we use an encoder set to replace with U+FFFD.
- NFKC must match Node's. Java 25 has Unicode 16 and Node's ICU has Unicode 17. Over every non-surrogate code point the two differ in one place: U+A7F1 becomes `S` in Node (24.15, ICU 78.2) and stays unchanged in Java (Temurin 25.0.5), where it isn't assigned yet (both checked). So we map U+A7F1 to `S` before `Normalizer`. A test compares Java's NFKC, with that mapping, against a digest of Node's NFKC over every non-surrogate code point. The digest is made once with the Node version production runs, and its file names that version, so a JDK upgrade that changes NFKC fails the test.
- New hashes use the same parameters, so a rollback still verifies them. Stronger, versioned hashes are a later change (TODO.md).
- Spring's `SCryptPasswordEncoder` uses another stored format and is not used.

### 6.2 Encryption with `BETTER_AUTH_SECRET` (twoFactor secret and backup codes, invite setup)

- Key = SHA-256(UTF-8 of the secret), the raw 32 bytes.
- Cipher: XChaCha20-Poly1305 with a random 24-byte nonce and no associated data.
- Stored value = lowercase hex of nonce (24 bytes) ‖ ciphertext ‖ tag (16 bytes).
- A value starting `$ba$` (the envelope Better Auth writes only with `BETTER_AUTH_SECRETS`, create-context.mjs and crypto/index.mjs) is refused as unreadable. `BETTER_AUTH_SECRETS` itself turns sign-in off (H19). Whether production ever set it is not known, so `settings:check` counts `$ba$` values in the twoFactor secrets, the backup-code lists and open invite setups before the switch, and the switch waits for zero (section 11).

### 6.3 TOTP

- The secret is 32 characters from `a-z0-9A-Z-_`, stored encrypted.
- The HMAC-SHA1 key is the UTF-8 bytes of that text. A decrypted value starting `base32:` is the upper-cased rest, base32-decoded; this app never writes that form, but we read it.
- RFC 4226 truncation, 6 digits, 30 s steps, counter = floor(ms / 30000), window T−1 to T+1. All three are computed and compared in constant time.
- Codes are java-otp's `int`, written as six ASCII digits with leading zeros (formatted under `Locale.ROOT`), and compared as ASCII strings. java-otp's string methods are not used: under a default locale such as `ar-SA` they write Arabic-Indic digits, and its string validation uses `Integer.parseInt`. About one code in ten starts with 0, so the test vectors include counter 14 = `029006` and counter 46 = `001403`, and one test runs under a default locale whose digits aren't ASCII.
- New: `twoFactor.lastAcceptedStep` (bigint, nullable). A code is right only if its counter is after it, set with `UPDATE … WHERE id = ? AND ("lastAcceptedStep" IS NULL OR "lastAcceptedStep" < ?)`. Zero rows changed means the code was used.

### 6.4 Backup codes

- 10 codes, each 10 characters from `a-z0-9A-Z`, written `xxxxx-xxxxx`.
- Stored as the encrypted `JSON.stringify` of the array: no spaces, and escaping as JavaScript does it.
- A used code is removed and the rest written back encrypted.
- An unreadable secret logs exactly one line, by role:
  - `Sign-in: BETTER_AUTH_SECRET can't read the owner's TOTP secret; it isn't the secret used at setup. See Recovery in docs/owner-sign-in.md.`
  - the member version: `… can't read this member's TOTP secret; it isn't the secret used when they registered. See Members in docs/owner-sign-in.md.`
  - the premium version: the same with `this premium account's`.

### 6.5 Rows Kotlin writes

- **user**: `id` is 32 characters from `[A-Za-z0-9]`; also `name`, `email` (lowercase), `emailVerified`, `createdAt`, `updatedAt`, `twoFactorEnabled`, `role`, and the new `firstName` and `lastName` (5.3, account routes). `name` is Better Auth's field and holds the role's label; the first and last name are the account's own.
  - Owner: name `Owner`, emailVerified true, no first or last name until Settings sets them; owner:reset keeps them.
  - Members: name `Member` or `Premium`, emailVerified false, twoFactorEnabled true, and the first and last name they registered with, as the name rule leaves them (7.4).
- **account**: `{id, accountId = userId, providerId: "credential", userId, password, createdAt, updatedAt}`.
- **twoFactor**: `{id, userId, secret, backupCodes, verified: true, failedVerificationCount: 0, lockedUntil: null, lastAcceptedStep}`.
- **session**: `id` and `token` are each 32 characters from `[A-Za-z0-9]` (the token is stored raw); `expiresAt` = `createdAt` + 86400 s; `updatedAt`; `ipAddress` (the client IP, or `""`); `userAgent` (cut to 256, listed); `userId`; `twoFactorVerified`.
- **verification**, all with `id`, `createdAt` and `updatedAt` set by the writer:
  - pending sign-in `2fa-<20 chars from a-zA-Z0-9-_>` (value: user id) and `2fa-attempts-<that identifier>` (value `"0"` to `"5"`), 600 s;
  - invite rows under identifier base64url-nopad(SHA-256(UTF-8 of `invite:<token>`)), value `{"kind":"invite","email":…,"role":…,"createdAt":<ms>,"wrongCodes":<int>[,"setup":{"secret":…,"backupCodes":…}]}`. That key order and no spaces are needed: listing finds rows by the prefix `{"kind":"invite",`.
  - Reads take the newest row by `createdAt`.
  - Consuming happens in one transaction: delete older rows with the same identifier, then `DELETE … WHERE id = ? RETURNING *`, and return nothing if no row came back or it had expired.
  - Writing a row again uses a new id and keeps `expiresAt`.
- **Random text** uses Better Auth's rejection sampling over the same alphabets, from `SecureRandom`.

### 6.6 Signed cookies

- On the wire: `encodeURIComponent(value + "." + base64(HMAC-SHA256(key = UTF-8 of BETTER_AUTH_SECRET, message = UTF-8 of value)))`. The signature is standard base64 with padding, 44 characters.
- Verify after decoding:
  - the last `.` is at index 1 or later;
  - the signature is 44 characters and ends in `=`;
  - the comparison is constant-time.
- Parse the Cookie header with better-call's rules, which tests pin:
  - split on `;`, and take parts that contain `=`;
  - trim the name and the value;
  - the first copy of a name wins;
  - a value starting with `"` loses its first and last character;
  - percent-decoding happens only when the value contains `%`.

### 6.7 Sessions, both ways

Kotlin keeps the same table, cookie name, signature and 24-hour fixed lifetime, valid while now ≤ `expiresAt`. So TypeScript sessions keep working under Kotlin, and Kotlin sessions keep working after a rollback. Kotlin never writes `dont_remember`. It only expires it on sign-out, as today.

### 6.8 Pruning, as the TypeScript backend does it

- Expired verification rows: at most once every 60 s per instance.
- `rateLimit` rows with `lastRequest` < now − 60 s: on a window reset.
- `authEvent` rows older than 90 days: once an hour.

### 6.9 `rateLimit` keys

- Per IP: `<ip>|<path without /api/auth>`.
  - IPv4 as is; IPv4-mapped addresses become IPv4.
  - IPv6 is masked to /64 and written as 8 groups of 4 lowercase hex digits.
  - With no client IP: `no-trusted-ip|<path>`.
  - `lastRequest` = the time of the last allowed request.
- Budgets: `global|<name>|minute|<minuteEndMs>` and `global|<name>|hour|<hourEndMs>`, with `lastRequest` = the window's end. Names: `/sign-in/email`, `/register`, and the new `/two-factor`.
- Hourly slots: `sign-in-log|counted-rows|<hourEnd>` and `sign-in-log|wrong-code|<hourEnd>`.
- OpenID Connect (5.6), each window at most 60 s, so the same pruning applies:
  - per IP: `<ip>|/oauth2/authorize` (10 per 10 s, taken only for a signed-in browser, just before a code is made), `<ip>|/oauth2/client-auth` (failed client authentication on token and revoke together, 10 per 60 s), `<ip>|/oauth2/unknown-token` (userinfo with no live token, 10 per 60 s);
  - per client, per clock minute, with `lastRequest` = the minute's end as for the budgets: `oidc-client|<id>|/oauth2/token|minute|<minuteEndMs>` (120), `oidc-client|<id>|/oauth2/userinfo|minute|<minuteEndMs>` (120), `oidc-client|<id>|/oauth2/revoke|minute|<minuteEndMs>` (60).
- A slot is taken with `UPDATE … SET count = count + 1 WHERE key = ? AND count < max`. If no row changed: read the row, then insert, retrying once on a race; two failed creates in a row are an error.

## 7. Validation layer

It all lives in the `http` and `validation` packages. Routes declare a schema; they never parse by hand.

### 7.1 Body shape (`http.BodyReader`)

- **Media type:** `application/json`, any case. The only parameter allowed is `charset=utf-8`. Otherwise 415 with the route family's message.
- **Content-Encoding:** absent or `identity`. Anything else gives 415 `The request could not be read.` (listed).
- **Size:** a Content-Length over 10240 gives 413 before anything is read. A chunked body that passes 10240 bytes also gives 413.
- **Bytes:** strict UTF-8 with no BOM. Bad bytes give 400 `Request body must be valid JSON.` (listed).
- **JSON:** Jackson 3 streaming with duplicate detection on, no comments, no single quotes, no trailing commas, no NaN, nothing after the value, at most 8 levels deep, strings at most 10240 characters, numbers at most 32 characters.
  - A top-level primitive is bad JSON.
  - A top-level array goes on to the route's schema, which refuses it.
- **Empty body:** treated as `{}`. With no body, Content-Type isn't required, as today.
- **GET routes:** a body (a Content-Length over 0, or any Transfer-Encoding, an empty chunked body included) gives 400 `{"error":"The request could not be read."}` before anything else (listed).
- **Gate paths:** any body at all gives 400 `Bad request.`.
- **Form bodies** (OpenID Connect's token and revoke, `http.FormCodec`):
  - `application/x-www-form-urlencoded`, any case, with no parameter but `charset=utf-8`. Content-Type is always required, even with no body.
  - The same identity-only encoding and 10240-byte cap.
  - Only visible ASCII, `+` for a space, every `%` followed by two hex digits, and the decoded bytes strict UTF-8.
  - A parameter sent twice is refused, however it is spelled (`a=1&%61=2`). Empty parts are skipped. Unknown parameters reach the handler, which ignores them.
  - Refusals are OAuth's `invalid_request`: 415 `Content-Type must be application/x-www-form-urlencoded.` or `The request could not be read.`, 413 `Request body is too large.`, 400 `The parameters are not a valid form.` or `A parameter is repeated.`.
  - Authorize reads its raw query with the same rules, at most 4096 characters. Nothing uses the servlet's `getParameter`.

### 7.2 Host and Origin (`http.OriginGuard`, POST routes only)

- **Host** is checked first. It must be on the allowlist: `ALLOWED_HOSTS` (a comma list) if set, otherwise the hosts of `BETTER_AUTH_URL` and `APP_ORIGIN`. An entry without a port matches that host on any port. An entry with a port matches only that port. Lowercase, exact, no wildcards. On Vercel, `Host` is the custom domain the visitor used (Vercel's request-headers page); that it holds for a service is checked on the staged deployment (section 11).
- **Auth routes:**
  - `Sec-Fetch-Site: cross-site` together with `Sec-Fetch-Mode: navigate` gives 403 `CROSS_SITE_NAVIGATION_LOGIN_BLOCKED` ("Cross-site navigation login blocked. This request appears to be a CSRF attack.").
  - A missing Origin, or `null`, gives 403 `MISSING_OR_NULL_ORIGIN` ("Missing or null Origin"), cookie or no cookie (listed).
  - An Origin other than `BETTER_AUTH_URL`'s origin, or a Host that isn't on the allowlist, gives 403 `INVALID_ORIGIN` ("Invalid origin").
  - `Referer` is not used as a fallback (listed).
- **Contact:** Origin must be exactly in the `APP_ORIGIN` set, and the Host on the allowlist. Otherwise 403 `{"error":"Request origin is not allowed."}`.
- **HOST_ONLY** (OpenID Connect's token and revoke): their callers are apps' servers, which send no Origin, so only the Host is checked, after the body. A Host outside the allowlist gets 400 `{"error":"invalid_request","error_description":"Request host is not allowed."}` and adds to a counted sign-in log row.
- **A refused Host is logged:** `Host not allowed: <host>`, cut to 64 characters with anything outside printable ASCII replaced by `?`, at most one line a minute per instance. On a staged deployment this shows which Host the container is sent (section 11).
- **Test fixtures and local runs:** set `ALLOWED_HOSTS=127.0.0.1`, because the tests' clients and Vite's proxy (`changeOrigin`) send `Host: 127.0.0.1:<port>`.

### 7.3 Field schemas and patterns (`validation`)

- **Object schemas:** each field has a type, a length cap, and a rule. Unknown keys are refused. Missing required fields are refused.
- **Patterns** match the whole input (Kotlin `Regex.matches`, ASCII classes written out, so `\d` never matches other digits):
  - invite token `^[A-Za-z0-9]{32}$`
  - TOTP code `^[0-9]{6}$`
  - backup code `^[A-Za-z0-9]{5}-[A-Za-z0-9]{5}$`
- **Email**, two rules, both ASCII only:
  - **The account email rule**, for emails that may already belong to an account: sign-in, `AUTH_OWNER_EMAIL` at start, and the email stored in an invite. It is exactly zod 4.6.7's `z.email()` pattern, which Better Auth uses at sign-in and the TypeScript invite store uses today: `^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$`. Nothing stricter, and no length cap beyond the 10240-byte body: every account that can sign in today passed it, and an invite made by the TypeScript backend before the cutover still registers and then signs in.
  - **The new email rule**, for emails that become new data: an invite made by owner:invite, the owner's email when owner:create makes the account, and contact. It is the account rule plus caps and label rules:
    - at most 254 characters;
    - the local part at most 64 characters;
    - at least two domain labels, each `[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?`;
    - a last label `[A-Za-z]{2,63}`.
  - Sign-in checks the email as sent. Invites, contact and the owner's email are trimmed first, and the invite and owner emails are also lowercased.
  - Registration doesn't check the stored invite email again; it was checked when the invite was made.
  - Both rules are linear on crafted input: a test runs each on crafted strings of about 9000 characters in under 10 ms, the best of five runs, as today's contact test did with one.
- **Passwords:**
  - Measured in UTF-16 units: 12 to 128 when set, at most 128 at sign-in.
  - A new password, from registration or from the CLI, may not contain unpaired surrogates, C0/C1 controls or U+FFFD (H9, H28).
  - Sign-in passwords are taken as sent, so no existing password is refused.
- **Constant-time comparisons** (`MessageDigest.isEqual`): password keys, cookie signatures, TOTP codes (all three counters, keeping the latest match), every backup code (no early exit), and the code typed during owner enrollment (H10, H29).

### 7.4 Contact text (`validation.ContactText`, used by `site`, and through `PersonName` for the account's names)

- **First**, JavaScript's `trim` on the raw text, so whitespace and line terminators at either end are dropped, as today's trim dropped them.
- **Then, before NFC**, the raw text left refuses:
  - controls (other than LF and TAB in the message);
  - format characters (for example the zero-width ones);
  - unpaired surrogates, private-use and unassigned code points, U+2028 and U+2029.
  - Anything outside the allowed set plus the typographic punctuation the mapping turns into ASCII plus combining marks U+0300 to U+036F is also refused. So compatibility characters that NFC would fold into ASCII, such as U+212A KELVIN SIGN, are refused rather than accepted as `K` (listed).
- **Then:** NFC, then today's punctuation mapping, then trim again.
- **name:** 1 to 100 UTF-16 units, from printable ASCII, the Latin-1 letters (`À-Ö`, `Ø-ö`, `ø-ÿ`) and Latin Extended-A (U+0100 to U+017F). No combining mark may remain after NFC.
  - Latin Extended-B (U+0180 to U+024F) is no longer accepted. It holds look-alikes of punctuation and of other letters (listed).
  - Only Latin letters are allowed, so a name can't mix scripts, and the usual cross-script confusables can't occur. That is why ICU isn't needed.
  - The account's first and last name (`validation.PersonName`, in the register and account routes' schemas) take this rule as it is, after a 1024-unit cap, and are stored as it leaves them. Names aren't unique and never identify an account.
- **email:** trimmed, then 7.3.
- **message:** 10 to 5000 units of `[\t\n\x20-\x7e]`, after the same steps.
- **Error messages and their order** are today's.

### 7.5 Client IP (`http.ClientIp`)

- `TRUST_PROXY_HOPS` defaults to 1 when `VERCEL` is set, else 0.
- The Vercel project sets `TRUST_PROXY_HOPS=1` explicitly, next to `PORT=8080`, because no Vercel page says which system variables a container gets. render.yaml already sets `TRUST_PROXY_HOPS=1`.
- With 0, the client IP is the socket address.
- With N ≥ 1, it is the Nth address from the right of `X-Forwarded-For`, strictly parsed. When that isn't a valid address there is no client IP: one shared bucket, and `ipAddress` null in the log (listed).
- Vercel overwrites `X-Forwarded-For` with the connecting address (its request-headers page). Whether that holds for a request routed to a service is checked after the deploy (section 11).
- The same value feeds the per-IP limits, the contact limit, sessions and the log. If it were wrong, every visitor would share one bucket (3 sign-ins per 10 s and 5 contact messages per 15 minutes for everyone), so the after-deploy checks look at it first.

### 7.6 Settings (`config.Settings`, read once at start)

- **Sign-in settings:** `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `DATABASE_URL` and `AUTH_OWNER_EMAIL` are set together or not at all, with today's rules and messages:
  - an https bare origin, or http for localhost, 127.0.0.1, `[::1]` and `*.localhost`;
  - a secret of 32 characters or more that isn't Better Auth's example value;
  - `postgres:` or `postgresql:`, with no host, hostaddr or port query parameters, and `sslmode=require` or `verify-full` (rewritten to verify-full) unless the host is loopback.
- **New:**
  - `AUTH_OWNER_EMAIL` is trimmed, lowercased and checked with the account email rule in 7.3 (zod's). Today it needs only `x@y.z`; an owner email that fails zod can't sign in today either.
  - The only query parameters allowed in `DATABASE_URL` are `sslmode` and `channel_binding`.
  - `BETTER_AUTH_SECRETS` or `BETTER_AUTH_TRUSTED_ORIGINS` being set turns sign-in off with a clear log line.
  - A bad sign-in setting turns sign-in off and logs `Sign-in is not configured.` with the reason, never a value.
- **Any variable holding U+FFFD is refused** (H28). The JDK decodes the environment with the process's locale, and under the C locale a non-ASCII byte becomes U+FFFD, so a value like an SMTP password with an accent would silently change. A native executable decodes it with the charset native-image ran under, whatever the locale at run time (the builder's `LANG=en_US.UTF-8` isn't installed there, so without a fix the binary decoded ASCII and refused every non-ASCII setting). So the image's native stage sets `LANG=C.UTF-8 LC_ALL=C.UTF-8` before native-image runs, and the smoke run sends a non-ASCII `CONTACT_FROM` without passing `LANG` (section 14).
- **Integers** (`PORT`, `API_PORT`, `TRUST_PROXY_HOPS`, `CONTACT_RATE_LIMIT`, `CONTACT_RATE_LIMIT_WINDOW_MS`, `SMTP_PORT`): decimal digits only, so no sign, whitespace, hex or exponent; then a range check (listed). Unset or empty uses the default, as today, except `PORT` and `API_PORT`, where empty is refused (today an empty `PORT` fails too).
- **`HOST`:** default `127.0.0.1`; empty is refused (today an empty `HOST` binds every interface).
- **`.env`:** `serve` reads `.env` from the working directory only when `HOST` is unset or loopback, as today's `dotenv` did for local runs. Its values never override the environment, a non-loopback `HOST` in it is refused, and lines are read as plain `NAME=value` with no shell expansion. The image sets `HOST=0.0.0.0` and has no `.env`, so a container never reads one.
- **At start** the server logs one summary line with names and states only, for example `Started: sign-in on, contact mail on, age on, GitHub token set, OpenID Connect on.`, plus one line per refused setting.
- **OpenID Connect** (5.6): `OIDC_SIGNING_KEY` and `OIDC_CLIENTS` are set together or not at all, and need sign-in on. A missing one, or a bad value, turns OpenID Connect off, never the start, and logs `OpenID Connect is not configured.` at ERROR with the variable's name and why, never its value. Both unset is off with no error; the summary line says `OpenID Connect off`. `settings:check` shows such a refusal as `turns OpenID Connect off`. An empty value, or one of only whitespace, counts as not set: with both blank, `settings:check` shows both as `unset`; with one blank, that one shows `refused (turns OpenID Connect off): Missing <name>.` So a paste that didn't take is plain to see.
  - `OIDC_SIGNING_KEY`: an RSA private key in PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----`), whose line breaks may be written as a literal `\n` (in `.env`, read a line at a time, they must be). It must hold the CRT values, be at least 2048 bits with exponent 65537, and verify its own signature. A PKCS#1 key is refused with how to convert it. The `kid` is its RFC 7638 thumbprint. `npm run oidc:key` makes one (section 13).
  - `OIDC_CLIENTS`: strict JSON, an array of 1 to 10 objects with exactly `id`, `redirectUris` and `secretSha256`. `id` matches `^[a-z][a-z0-9-]{0,31}$`, each its own. `redirectUris` holds 1 to 5 different absolute URLs of at most 512 characters, compared exactly, so scheme and host must be lowercase, with no fragment and no user info; https, or http to a loopback or `*.localhost` host, and then only while `BETTER_AUTH_URL` is itself http. `secretSha256` holds 1 or 2 different base64url SHA-256 hashes (43 characters) of client secrets; two let a secret be rotated with no gap. `npm run oidc:client` makes a secret and its entry (section 13).
- **`PROFILE_BIRTH_YEAR` and `PROFILE_BIRTH_MONTH`:**
  - both or neither;
  - `^[0-9]{4}$` and `^[0-9]{1,2}$`;
  - a year from 1900, and a month from 1 to 12;
  - not after the current month in the zone.
- **`PROFILE_TIME_ZONE`:** an exact region ID from the JDK's zone list. Offsets, `Z` and other casing are refused.
- **`GITHUB_USERNAME`:** default `Gahyki`, matching `^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$`.
- **`GITHUB_TOKEN`:** tab, LF, CR and space at either end are trimmed. Fetch trimmed the header value `Bearer <token>`, so only the token's end; trimming its start too is a lenient change (section 9). What's left must be visible ASCII; anything else (a space or a control inside, or nothing left) stops the start. Without the trim, the JDK refuses the header and the request fails.
- **SMTP:** complete only when `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `CONTACT_FROM` are all set. `SMTP_SECURE` is on only for the exact `true`, or with port 465. `CONTACT_TO` and `ALERT_TO` are trimmed.
- **`CONTACT_FROM`, `CONTACT_TO` and `ALERT_TO`**, when set, must each be one address as the mailer parses it (Angus Mail's strict parse, and not a group). A list or a group stops the start, because every send would refuse it (emailjs took a list).
- **`APP_ORIGIN`:** comma list, trimmed, empties dropped. Default `http://localhost:5173,http://127.0.0.1:5173`.
- **Bad settings** other than sign-in's stop the server at start with the variable's name, as today. Because the rules are stricter than today's, `npm run settings:check` runs the same parser against production's values before the switch (section 11).
- `Settings.toString` never prints a secret.

## 8. Hardening, each with a test that fails without it

| Id | Rule | Test (fails without the rule) |
| --- | --- | --- |
| H1 | Unknown JSON keys refused on every body (sign-in `rememberMe` and `callbackURL`, verify `trustDevice` and `disableSession`, any key on sign-out, register's extra fields, an id on the account routes) | each route with an extra key answers 400 and changes no row; a sign-out with a key keeps its session; an account route with `id`, `userId` or `email` changes no row |
| H2 | Duplicate keys, bad UTF-8, BOM, trailing data and deep nesting refused | each gives 400 bad JSON; a duplicate `name` no longer delivers the last one |
| H3 | Only identity encoding and the utf-8 charset; 16 KiB header cap; 10240-byte body cap; per-field length caps | a gzip body gives 415; a 10241-byte body gives 413; an 8000-character User-Agent is still accepted; a 16300-byte head passes and a 16500-byte one gets 431 |
| H4 | Content-Type and body are checked before Host and Origin; validation comes before budgets and limits | a cross-origin or malformed sign-in leaves the budget and limit rows untouched |
| H5 | Origin required on every POST and exactly matched; Host allowlist; no Referer fallback | a sign-in, sign-out, register step, account route or contact with no Origin, a wrong Origin, or a wrong Host gives 403 |
| H6 | The new email rule (7.3) for new emails: invites, contact, a new owner account. Sign-in keeps the account rule (zod's) | contact refuses `x,y@a.bc` and `<x>@a.bc`; an invite refuses a label ending in `-`; an account and an open invite whose email zod accepts but the new rule refuses (a 64+ character label, a label ending in `-`) still register and sign in |
| H7 | Contact name and message: raw-text refusals before NFC, Latin-only names | the Kelvin sign, U+01C3 and a zero-width space in a name are refused |
| H8 | TOTP and backup codes and invite tokens by exact pattern, before any try is used | `not-a-backup-code` gives 400 VALIDATION_ERROR and the failure count stays the same |
| H9 | New passwords, from registration and the CLI, refuse unpaired surrogates, C0/C1 controls and U+FFFD; the finish password is capped at 1024 UTF-16 units before the invite is read | a finish with an unpaired surrogate, a tab or U+FFFD gives 400 and makes no account; a 1025-unit one gives 400 before the invite is read; owner:create refuses the same; the SPA refuses them before sending |
| H10 | Constant-time backup-code compare | a counting compare bean during real verify-backup-code requests: 10 calls for a wrong code and for the first stored code, 9 for the last once one is used |
| H11 | Uniform errors: an invite whose email has an account answers INVALID_INVITE on every step; sign-in hashes a dummy password for an unknown email | the check, start and finish answers are identical for an existing and a missing account; a hash spy sees one full scrypt check for an unknown email and for an account with no password, as for a wrong password |
| H12 | TOTP replay refused: the step must be after `lastAcceptedStep`; registration and owner enrollment count as accepted | a second sign-in with the same code in the same step gives 401 INVALID_CODE; signing in with the registration code gives 401 |
| H13 | The per-account slot is taken atomically before the code is checked; at 10 the account locks; a count of 10 or more with no lock lets the next check in, as Better Auth does | 20 wrong codes in parallel over 4 pending sign-ins: at most 10 are checked, and the rest get 429 ACCOUNT_TEMPORARILY_LOCKED; on a count of 10 with no lock a right code signs in, and 4 queued codes check exactly 1 |
| H14 | Global code-check budget, 10 a minute and 60 an hour; a right code gives its slot back | with the budget at 3, 5 parallel wrong codes on 5 accounts give exactly 3 INVALID_CODE and 2 429s |
| H15 | Cookie signatures are checked before any database read; on both code routes the `two_factor` check comes before the per-IP limit | an unsigned `session_token` on sign-out, get-session, `/api/me` or a well-formed, same-origin request to either account route makes zero database calls (a counting data source); on verify-totp and verify-backup-code, no `two_factor` cookie and a forged one each give 401 INVALID_TWO_FACTOR_COOKIE with zero database calls |
| H16 | Code checks need the pending sign-in and ignore any session cookie; a password alone never makes a session | verify with only a valid session cookie gives 401 INVALID_TWO_FACTOR_COOKIE; sign-in for an account with `twoFactorEnabled` false sets no session cookie |
| H17 | A failed sign-out answers 503 | with session deletes failing, sign-out gives 503 SIGN_OUT_FAILED and get-session still returns the session |
| H18 | The session token is no longer in JSON bodies | the get-session and verify answers have no `token` key |
| H19 | `BETTER_AUTH_SECRETS` and `BETTER_AUTH_TRUSTED_ORIGINS` refused; `$ba$` ciphertexts refused | with either variable set, sign-in is off (503) |
| H20 | `X-Forwarded-For` trusted only with `TRUST_PROXY_HOPS` ≥ 1 (default 1 on Vercel), strictly parsed | with hops 0, two clients with different forwarded addresses share one limit bucket |
| H21 | Strict settings: decimal integers, no empty `HOST` or `PORT`, a strict `GITHUB_USERNAME`, the exact time zone, no future birth month, a limited set of `DATABASE_URL` parameters, `SERVER_*`/`SPRING_*` can't rebind the server | each bad value fails at start; `SERVER_ADDRESS=0.0.0.0` doesn't change the bind |
| H22 | Gate: firewall-refused spellings and non-canonical paths give 404; bodies give 400; only the landing's one file is served | `//`, `/;v=1`, `/.`, `/a/..` and `/%2F` give 404 signed out and in; `/index.html` and `/%69ndex.html` give 404 signed in; no spelling reaches a file beside the landing; a GET with a body gives 400 |
| H23 | Exact API paths: case-sensitive, no trailing slash | `/API/HEALTH` and `/api/health/` give 404 |
| H24 | GitHub: upstream body capped at 1 MiB; no redirects and no proxy; a reply must be UTF-8; stars must be non-negative integers; a header the JDK refuses never puts its value in a log | a 2 MiB upstream reply gives 502; a 301 gives 502 and a default proxy gets nothing; a 0xFF byte gives 502; a reply with stars `-5` or `1.5` gives 0; a token ending in LF is sent trimmed, and one the JDK refuses leaves no token in the logs |
| H25 | SMTP: STARTTLS required when not on implicit TLS, the server's name checked, a 15 s deadline on the whole send, From, To and Reply-To each a single parsed address, checked at start for the settings | a stub SMTP server on 127.0.0.1 without STARTTLS gives 502; a stub that stalls gives 502 within the deadline; a list in `CONTACT_FROM`, `CONTACT_TO` or `ALERT_TO` stops the start with its name |
| H26 | Stored session `userAgent` cut to 256 | a 8000-character User-Agent stores 256 |
| H27 | Database errors never put row values in logs: pgjdbc's `logServerErrorDetail=false` (its default is true, which adds `Detail: Failing row contains (…)` to exception messages) | forced `check (false) not valid` failures on the user, account, twoFactor and session inserts leave no password hash, ciphertext, session token or email in the captured logs |
| H28 | Input must decode as UTF-8: a setting holding U+FFFD is refused; the CLI won't prompt unless both `Console.charset()` (stdout.encoding) and stdin.encoding are UTF-8 | a setting holding U+FFFD fails at start (sign-in off for sign-in's); a PTY run under `LC_ALL=C` typing a non-ASCII password stops with the locale message and writes nothing |
| H29 | Constant-time password-key, cookie-signature and TOTP compares; a TOTP match records the latest of the three steps | a counting compare sees one full-length compare per password check and per signed cookie, right or wrong, and three per TOTP check, right or wrong; when two steps share a code, the later one is recorded |
| H30 | OpenID Connect form bodies and the authorize query read strictly (7.1): the form type, utf-8 only, identity encoding, 10240 bytes, good escapes, strict UTF-8, no parameter twice in any spelling; the query at most 4096 characters | `FormCodecTest`; in `PipelineTest`, a repeated parameter, a bad escape, a gzip or 10241-byte body each give 400, 415 or 413 `invalid_request` before the handler; an over-long or repeated authorize query gets the fixed 400 page (`AuthorizeTest`) |
| H31 | HOST_ONLY: token and revoke need an allowed Host, with no Origin needed, refused in OAuth's shape | `PipelineTest`: a wrong Host gets 400 `invalid_request` and no handler, with no Origin needed; `TokenTest`: the refusal is a counted row |
| H32 | A code works once, for its own client: one conditional `update … returning`; a second use revokes what the first issued; a wrong `redirect_uri` or verifier uses it up | `OidcRowsTest`: of parallel exchanges of one code exactly one issues and the others revoke it, and a second use after a prune still revokes; `TokenTest`: a replay revokes the first exchange's tokens, and another client's code changes nothing |
| H33 | PKCE S256 only: `code_challenge_method=S256` required, the verifier's SHA-256 compared in constant time | `AuthorizeTest`: `plain` or no method goes back with `invalid_request` and makes no code; `TokenTest`: a wrong verifier is `invalid_grant`; `OidcPartsTest`: RFC 7636's own example |
| H34 | Refresh tokens rotate by the newest-used-token rule (D4), with the family locked: a token whose later generation was used revokes the family; one whose later ones went unused (a lost answer) still rotates | `OidcRowsTest` and `TokenTest`: true reuse revokes every refresh and access token of the family; a lost answer gets a new token and the next refresh works; parallel refreshes of one token each get their own generation; a revoke during a refresh also revokes the token it issues; a sign-out, a member removal or an account's own deletion during a refresh or a code exchange waits, then deletes what it issued; a grant or a revoke that starts during a delete of its user or session, during `owner:reset`'s delete, or during an account's own deletion, waits for it and finds nothing |
| H35 | Client authentication first, Basic only; failures count per IP, a client's calls per client, with no shared budget | `TokenTest`: a flood of bad secrets from one address gets 429 after 10 and leaves a good client's refresh from that address working; one client at its limit leaves the other's calls working, each route's count is its own, and the next clock minute starts it over; a Basic challenge only to a Basic caller |
| H36 | OpenID Connect off is absent: its routes answer the unknown-path 404 before any body, Host or database | `OidcContextTest`: with no settings, one setting, a bad one, or sign-in off, every route is the JSON 404 with zero database calls |
| H37 | The account routes write only for the checked session: each write is keyed to that session as well as the user, and the delete's SQL takes only `member` and `premium` rows | a session that ends between the check and the write leaves the names and the account as they were and gets 401; the delete statement run with the owner's own id and session deletes nothing |
| H38 | The names' values decide nothing: they are read only with the `profile` scope, only once the session check has let the account in, and at the code exchange inside the code's transaction, so a failed read leaves the code unused | `TokenTest`: while the names can't be read, a refused account still gets `invalid_grant` at token and 401 at userinfo, a grant without `profile` still gets its tokens and userinfo, and a code with `profile` gets 503 and works once they can be read again |

Check each test by turning its rule off, seeing the test fail, then turning the rule back on.

## 9. Changes to public behaviour (for the PR)

Hardening (section 8):

1. **Unknown body keys** give 400 VALIDATION_ERROR on the auth routes and the generic 400 on contact. They used to be ignored, except on contact. This covers sign-in `rememberMe` (no more browser-session cookie), `callbackURL` (no more `Location` on a 200), verify `trustDevice` (VALIDATION_ERROR in place of 400 with no code), `disableSession`, any key on sign-out (`{"callbackURL":"/"}` got 200), and register's extra fields (which got 200 and set nothing).
2. **Duplicate JSON keys, bad UTF-8 and a BOM** give 400. Content-Type parameters other than `charset=utf-8` give 415. A body sent with `Content-Encoding: gzip`, `deflate` or `br` gives 415 before it is read: Express decoded those and answered normally, and a plain body labelled gzip got 400. Browsers don't compress request bodies.
3. **Origin is required** on every POST, with or without cookies, including sign-out and the code checks. It used to be enforced only with a cookie, an Origin, a Referer or Sec-Fetch headers, and contact allowed a missing Origin; Express's shortcuts answered cookie-less sign-outs and code checks before any Origin check. Referer is no longer a fallback. So a code check with a bad body or Origin and no cookies gets 400 VALIDATION_ERROR or 403, where it got 401 INVALID_TWO_FACTOR_COOKIE.
4. **A Host check** on every POST: a Host outside the allowlist gives 403 INVALID_ORIGIN on the auth routes.
5. **Precedence:** a request that is both wrong-origin and wrong-type now gets 415 before 403. Guard and validation refusals spend no budget and make no limit row, and a budget refusal makes no per-IP row.
6. **Stricter email syntax for new emails:** contact, new invites (the register API's store and `owner:invite`) and a new owner account refuse RFC specials (`,<>;"\()`), leading or double dots, labels that start or end with `-`, and anything over the 254/64/63 caps. An invite email holding U+212A (the Kelvin sign) is refused; JavaScript's `toLowerCase` made it an invite for the ASCII `k` address. Sign-in is unchanged (zod's rule), and so are invites already stored. `AUTH_OWNER_EMAIL` now needs zod's rule, where it used to need only `x@y.z`. Contact used to take any visible ASCII, so on contact these are also new refusals:
    - in the local part, every character but letters, digits and `. _ ' + -` (so ``!#$%&*/=?^`{|}~[]:`` too), a trailing dot, and a final `'`;
    - in the domain, `_` and any other character but letters, digits and inner hyphens, so `[127.0.0.1]` too;
    - a last label that isn't 2 to 63 letters: one letter, digits, a hyphen, or an IDN top-level label such as `xn--p1ai`.
7. **Contact names and messages:** names refuse Latin Extended-B. Both fields refuse raw characters that NFC would fold into an allowed one, anywhere in the text: U+037E (`;`), U+1FEF (`` ` ``) and U+212A (`K`), and in names U+212B (`Å`). Whitespace at either end is still dropped, as today.
8. **Malformed TOTP or backup codes** give 400 VALIDATION_ERROR and use no try. They used to count as wrong codes.
9. **New passwords** (the register finish, `owner:create`, `owner:reset`) refuse an unpaired surrogate, a C0 or C1 control (tab included) or U+FFFD with 400 VALIDATION_ERROR, checked before the invite is read. A finish password over 1024 UTF-16 units gets 400 VALIDATION_ERROR before the invite is read, where it got INVALID_INVITE, SETUP_NOT_STARTED or PASSWORD_TOO_LONG by the invite's state; 129 to 1024 units still get PASSWORD_TOO_LONG in today's order. The SPA refuses both before it sends.
10. **ALREADY_REGISTERED is gone:** an invite whose email has an account, at open or in the finish's unique-email race, answers 401 INVALID_INVITE with the unknown invite's body and headers, logged as a counted row.
11. **TOTP codes are single-use.** The registration and enrollment codes count. Signing in right after registering or enrolling needs the next code. So the sign-in dialog says so: a wrong TOTP code shows `Wrong code, or one already used: wait for the next code.` and a wrong backup code `Wrong code, or one already used.`, where both showed `Wrong code.`; the answer on the wire is the same 401 for a wrong and a used code.
12. **At most 10 code checks per account** per lock period, even when sent in parallel. A global code-check budget (10 a minute, 60 an hour) adds `CODE_BUDGET` 429s with `X-Retry-After`.
13. **Badly signed cookies** are treated as absent before any database read. So get-session and sign-out with an unsigned session cookie, and a code check that names the session or two-factor cookie but has no validly signed two-factor cookie, no longer use a per-IP limit row (item 26 has the code checks' log rows).
14. **Code checks ignore a session cookie:** a verify with only a live session gets 401 INVALID_TWO_FACTOR_COOKIE, where a right code got 200 and a wrong one 401 `INVALID_CODE` (`INVALID_BACKUP_CODE` on verify-backup-code). Neither is logged now (item 26). A password alone never makes a session.
15. **A right password ends the session its request names:** the session row of a validly signed session cookie on a sign-in with the right password is deleted, as the answer already expires that cookie. The TypeScript backend left the row live for up to 24 h. A wrong password ends nothing.
16. **A failed sign-out** answers 503 `SIGN_OUT_FAILED`.
17. **The session token** is no longer in the get-session and verify bodies.
18. **`BETTER_AUTH_SECRETS` and `BETTER_AUTH_TRUSTED_ORIGINS`** turn sign-in off.
19. **Client IP:** `X-Forwarded-For` is used only with `TRUST_PROXY_HOPS` ≥ 1, taking the Nth entry from the right. A junk value (`junk`, `1.2.3.04`) means no IP: a shared limit bucket, an empty session `ipAddress`, a null log `ipAddress` and `IP: unknown` in alerts, where the raw text was stored cut to 64. With hops of 1 or more and no `X-Forwarded-For` at all, contact uses the shared bucket too, where it used the socket address; Vercel always sets the header.
20. **Strict settings parsing:** `" 5 "`, `0x10` and `1e3` are refused; empty still means the default, except for `PORT`. A lowercase or offset time zone is refused. A future birth month is refused (it used to show age −1). An empty `HOST` or `PORT` is refused. A value holding U+FFFD is refused. A `GITHUB_TOKEN` with a space or a control inside stops the start; tab, LF, CR and space at either end are trimmed (fetch trimmed them only at the end, as the token ended the header value). A list or a group in `CONTACT_FROM`, `CONTACT_TO` or `ALERT_TO` stops the start, where emailjs sent to a list.
21. **Gate:**
    - Firewall-refused spellings get 404, even signed out. They used to get the 302.
    - `//` inside a path, and percent-encoded names under `/sandbox-assets/` while the sandbox was there (item 50), get 404 when signed in.
    - A body gives 400 `Bad request.` with gate headers. It used to give an Express JSON 400 with no gate headers, and only for a malformed JSON body.
    - Under `/sandbox-assets/`, until the sandbox went (item 50), only `.js` and `.css` files whose names matched `[A-Za-z0-9][A-Za-z0-9._-]*`, directly in the folder, were served; express.static served any type and subfolders.
    - No file is read through a symbolic link: a linked `index.html` counts as not built (503).
    - The build is kept in memory and read again when its `index.html` changes (5.5), where send read each file on every request.
    - Range is ignored (200, where send answered 206), and the ETag is a strong SHA-256 tag, where send's was weak.
22. **API paths** are case-sensitive, with no trailing slash. **A GET with a body** (a Content-Length over 0, or any Transfer-Encoding, an empty chunked body included) gets 400 `{"error":"The request could not be read."}` on every route, before anything else: get-session too (in the api family, while sign-in is on), and `/api/me` even with sign-in off, where it answered 503. Express ignored a body it didn't parse; a JSON one it parsed, so a bad one got 400 `Request body must be valid JSON.` and one over 10 kB 413, and Better Auth answered get-session's text/plain body with 415. A browser's fetch can't send a GET body.
23. **GitHub:** a 1 MiB cap on each reply; redirects aren't followed (a 301 is a failed request), and the JVM's proxy settings are ignored; a reply that isn't UTF-8 fails, where `r.json()` put in U+FFFD; nesting deeper than 64 or a number longer than 64 characters fails; star counts must be whole numbers from 0 to 2^53−1, else 0. The 8 s deadline is today's.
24. **SMTP:** STARTTLS must succeed unless implicit TLS is used, with the server's name checked; a 15 s deadline on the whole send, and a parsed Reply-To. `CONTACT_FROM`, `CONTACT_TO` and `ALERT_TO` are each one address (item 20). Mail now has `MIME-Version` and quoted-printable for non-ASCII text. It used to claim `7bit`. A name in `CONTACT_FROM`, `CONTACT_TO` or `ALERT_TO` still goes out as a UTF-8 encoded word, as emailjs wrote it.
25. **Session `userAgent`** is cut to 256.
26. **The sign-in log:**
    - Sign-in refusals before the budget (the 403 origin codes, `VALIDATION_ERROR`, `INVALID_EMAIL`, `PASSWORD_TOO_LONG`) add to counted rows. They had their own rows, as they came after the budget, so the log is again capped at about 90 rows an hour.
    - Code-path `VALIDATION_ERROR` rows from a request with a pending sign-in's cookie carry no account, where the pending sign-in's account was logged.
    - Code-path refusals of requests naming neither cookie (a bad body or Origin) are counted rows; nothing was logged.
    - Code checks that name the session or two-factor cookie but carry no validly signed two-factor cookie (a forged or badly signed one, or a session cookie alone, live or not) are no longer logged and use no per-IP limit row. They used to add a counted `401 INVALID_TWO_FACTOR_COOKIE` row, and with a live session a right or wrong code added its own row (200, `INVALID_CODE` or `INVALID_BACKUP_CODE`) and could mail the owner its alert. Requests naming neither cookie are unchanged: Express's shortcut answered them unlogged.
    - `CODE_BUDGET` is a new counted code.
    - The `Wrong sign-in code` alert says "It only gets that far after a correct password." in place of "... or with a live session.".
    - A new console line, `Sign-in: BETTER_AUTH_SECRET can read this account's TOTP secret but not its backup codes.`, when only the backup-code list is unreadable.

Other changes:

27. **API JSON** has no weak ETag and no 304. Nothing relied on either; the cacheable routes keep their `Cache-Control`.
28. **Unknown `/api/auth/*` paths** answer 404 even when sign-in is off. They used to answer 503.
29. **Tomcat's parser** answers some requests before our filters, and on unusual or malformed framing it doesn't always agree with Node's. The cases below are the ones found in testing, not a complete list. Browsers send none of those where the two differ, short of a head near 16 KiB. On Vercel the container's requests come from Vercel's proxy; which of these it would pass on is not verified.
    - Tomcat's own answers have no body and `Connection: close`, as Node's had, but carry the header set in 5.1, which Node's didn't. They take the path's header policy, except where Tomcat couldn't read the path (a control character, DEL or a byte over 0x7F in the target, a method it can't read, a target over 16 KiB, a `#`): those carry the gate's headers whatever the path.
    - The same status as from Node: a space, tab, control character, DEL or byte over 0x7F in the target gets 400, and so do HTTP/1.1 with no Host and versions such as 1.2 or 2.5; a request line or header block over 16 KiB gets 431, and so do more than 1000 header lines.
    - Node's 16 KiB cap let some heads of many short lines through (an 18 KB head of 1000 lines got 200). Tomcat counts every byte, so those get 431.
    - Tomcat refuses these with 400, where Node answered them:
      - a transfer coding other than chunked, `identity` included, and chunked after another coding (`gzip, chunked`). Node read `gzip, chunked` as chunked, and answered `identity` or `gzip` with no body; it refused some of them with a body.
      - `HTTP/0.9` or `HTTP/2.0` written in a request line with headers.
      - two Host headers, or a Host that isn't a valid host name, such as `my_host.example` or `a b`.
      - an absolute-form target naming another host than Host's, such as `GET http://other.example/api/health` with Host 127.0.0.1.
    - A GET line with no version is read as HTTP/0.9: Tomcat reads no headers and sends the body alone, with no status line and no headers. Node answered with HTTP/1.1 and the 5.1 headers.
    - The other way round, Tomcat takes what Node refused with 400: bare LF line endings and an obs-fold continuation line (RFC 9112 lets a server take or refuse both), and a lowercase method such as `get`, which gets the firewall's 404.
    - A path it won't decode gets 400: `/api/health%00` got Express's JSON 404.
    - A raw `#` anywhere in the request target, and a raw `\` in its path, get 400. Node dropped the fragment and answered, and Express sent such a path to the gate. Browsers send neither: they keep the fragment to themselves and turn `\` into `/`. The other characters browsers send unencoded, ``" < > [ ] ^ ` { | }`` anywhere and `\` in the query, are taken, as Node took them.
    - A request with both Content-Length and Transfer-Encoding is read by its Transfer-Encoding, and the connection closes after the answer (RFC 9112's rule). Node refused it with 400.
    - A request target of `*`: `OPTIONS *` gets Tomcat's own 200 with `Allow: GET, HEAD, POST, PUT, DELETE, OPTIONS, TRACE` and none of the 5.1 headers, since it never reaches the filters; any other method gets 400. Express sent both to the gate. `CONNECT` gets 400; Node closed the connection with no answer.
    - Header values take the same bytes Node took: a UTF-8 cookie or User-Agent is fine, and a control character other than tab gets 400 from both.
    - Tomcat also closes the connection after any 400, 408, 411, 413, 414, 500, 501 or 503 answer of ours (`Connection: close`), where Node kept it open.
30. **On Vercel**, vercel.json's static header rules apply only to the `web` service (section 12). API and gate answers carry only Kotlin's headers, now including `Permissions-Policy`. Today some of them may get duplicate CSP and Referrer-Policy headers; whether Vercel merges or duplicates those is not verified.
31. **On Vercel**, missing `/assets/*` files on the app host are answered by the `web` service's 404, no longer by the gate.
32. **Local runs:** `npm run dev` and `npm run dev:api` run the Kotlin server, so they need Java 25 and `npm run build:api` first. `.env` is still read for local runs (7.6). The README's two-host recipe needs `ALLOWED_HOSTS=127.0.0.1`, because Vite's proxy sends `Host: 127.0.0.1:<port>`.
33. **Wire spelling.** Tomcat writes the status line with no reason phrase (`HTTP/1.1 200 `, where Node wrote `HTTP/1.1 200 OK`) and sends no `Keep-Alive: timeout=5`; clients ignore the reason phrase, and nothing in this repo reads `statusText`. **Content-Type:** where the api family answers (the api routes, and the auth answers Express sent today: the cookie-less get-session, sign-out and code-check shortcuts, the sign-in and register budgets' 429 and the early 500s of section 4) and on the gate, Tomcat writes `application/json;charset=utf-8` and `text/plain;charset=utf-8`, with no space before `charset`, where Express wrote `; charset=utf-8`. The other auth answers are `application/json` with no charset, as Better Auth's were (better-call sets it so). Every reader checks the type, not the spelling.
34. **Validation messages:** the code pattern shows as `/^[0-9]{6}$/` (it was `/^\d{6}$/`), and a request with no body is read as `{}`, so it names the first missing field (`[body.token] Invalid input: expected string, received undefined`) where it said `[body] ...received undefined`.
35. **Log lines of unexpected 500s** are `Unhandled API error. <first line>` and `Registration failed. <first line of the database error>`, where the TypeScript backend logged the whole message.
36. **Stored invites are read strictly:** a value with duplicate keys, a number longer than 32 characters or nesting deeper than 8 is not an invite. The TypeScript backend never writes those.
37. **get-session and a `session_data` cookie:** Better Auth expired a `session_data` cookie sent next to a valid session; Kotlin doesn't. Neither backend ever sets that cookie.
38. **The site's stylesheet** takes class names from `index.html` and `src/` only (`src/style.css`), where Tailwind read files across the whole repository. Six rules no element uses leave it (`.contents`, `.grow`, `.invisible`, `.outline`, `.shrink`, `.table`), so its file name changes once, and a change outside the page's files no longer changes it.

Owner scripts (section 13 has the whole list):

39. They run on the JVM after `npm run build:api`; `npm run db:generate` is gone, and `npm run settings:check` is new.
40. They ask only on a terminal, with stdin and stdout both a terminal and both UTF-8; otherwise settings come from the shell alone, and `owner:create`, `owner:reset` and `owner:check`, which always ask, stop at once with `Error: Run this on a terminal, with neither its input nor its output piped or redirected: it needs to ask questions.`. TypeScript read their answers from piped stdin.
41. The live check refuses the JDK setting `jdk.internal.httpclient.disableHostnameVerification` as it refuses `NODE_TLS_REJECT_UNAUTHORIZED=0`, waits for a code from a later step than the last accepted one (refusing waits over 180 s), loads the landing and its first script, and stops before any code when production reports no TOTP for the account.

OpenID Connect (new; section 5.6):

42. **Six routes under `/api/oauth2`**, on the app host only. There they used to get Vercel's own 404, as any `/api` path no rule sends to the api does; now the api service answers them, with its JSON 404 until `OIDC_SIGNING_KEY` and `OIDC_CLIENTS` are set.
43. **`/sign-in#continue=<request>`:** with a request authorize wrote, a sign-in on the app host, or a session found when the page loads, goes back to authorize, and so to the app, in place of the landing. Any other `#continue=` value shows a fixed text in place of the landing.
44. **Ending a session ends the app grants made from it.** Sign-out, `owner:sign-out`, `owner:reset`, removing a member, a member or premium account deleting itself (47), and a session's own end delete or end its codes and tokens with it. An app that reads the account again within 5 minutes, as the Archive does, signs the person out by then.
45. **The start line** ends with `OpenID Connect on` or `off`, and `settings:check` lists `OIDC_SIGNING_KEY` and `OIDC_CLIENTS`.
46. **Two CLI commands:** `oidc:key` and `oidc:client` (section 13).

Account settings (5.3, 5.4):

47. **Two new routes**, `POST /api/auth/account/name` and `POST /api/auth/account/delete`: a signed-in account sets its first and last name, and a member or premium account deletes itself, with sign-in log rows and a warning line for the delete, and no mail to the owner. Better Auth's `update-user` and `delete-user` paths still get 404.
48. **`/api/me`** also sends `firstName` and `lastName`, each null until set, before `menu`.
49. **Registration** needs `firstName` and `lastName` at start and finish, stores them on the new account, and puts them in its alert.

The Archive card (5.4, 5.5):

50. **The sandbox is gone.** Its page, its build (`sandbox/`, `vite.sandbox.config.ts`, `npm run build:sandbox`), its files in the image and the sandbox CSP went with it. Every gate answer but the landing's, none of them a page, now carries `gateCsp`, `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, where it carried the sandbox's, which let its own files load. On the app host, `/sandbox` and `/sandbox-assets/*` answer as any other unknown path there: signed out the gate's 302 to `/sign-in`, signed in its 404 `Not found.`, where they served the sandbox. vercel.json had no rule of their own, so its routing is unchanged.
51. **The landing's one card is the Archive's**, a link to `https://archive.gahyki.com/api/auth/sign-in`, for the owner and premium accounts. A member's `/api/me` menu is `[]`, where it held the sandbox, and the landing shows "No apps for your account yet." under the Apps heading, where focus still starts and which the line describes. An app page's `href` may now be another app's https address on its own gahyki.com host (5.5); `appPages` entries name it `href`, where they had `path`. A path on the host must be `/[a-z][a-z0-9-]*`, on the page too, where it took any path that stayed on the host.

Names for apps (5.6):

52. **A `profile` scope.** authorize keeps `profile`, which it used to drop, so a grant can be `openid email profile`. With it, the ID token and userinfo carry `given_name` and `family_name` once the account has set both names, and discovery lists the scope and both claims. A grant made before keeps the scope it got, without `profile`, until the next sign-in to the app.

## 10. Database

- **Access:**
  - `DATABASE_URL` becomes a JDBC URL plus properties: user and password percent-decoded, `sslmode=verify-full` with `sslfactory=org.postgresql.ssl.DefaultJavaSSLFactory` (so the JDK trust store is used, not `~/.postgresql/root.crt`), `channelBinding` when given, `prepareThreshold=0` (safe behind Neon's pooler), and `logServerErrorDetail=false` (H27).
  - Why the last one: pgjdbc 42.7.15 defaults `logServerErrorDetail` to true (read in its `PGProperty`), which puts the server's `Detail: Failing row contains (…)` into exception messages. A not-null or check failure on an insert would then print the scrypt hash, the encrypted TOTP secret and backup codes, or the raw session token into Vercel's logs. node-postgres keeps that detail out of `error.message`, which is why today's identical log lines don't leak it. Log lines that carry an exception show its first line only.
  - Hikari: at most 5 connections, idle timeout 10 s (its minimum), connect timeout 5 s, and no connection at start (`initializationFailTimeout` −1), so `/api/health` and cold starts don't wait for the database.
  - The `DataSource` bean always exists (section 3.1). While sign-in is off it refuses every connection; Spring Boot's own data source auto-configuration is excluded.
  - Plain SQL through `JdbcClient`, in a few small repository classes per package. Transactions through `TransactionTemplate`, READ COMMITTED.
- **Migrations:**
  - The ledger is unchanged: `create table if not exists "schemaMigration" ("name" text primary key, "appliedAt" timestamptz not null default now())`.
  - Files `db/migrations/*.sql` are applied in code-unit name order, each in its own transaction with `set local lock_timeout = '5s'`, run as one multi-statement simple query, then the ledger insert.
  - The output is `Applied <name>.` per file, then `Database is up to date.`.
  - `DATABASE_URL_UNPOOLED` is read first, then `DATABASE_URL`.
  - Scripts check for missing migrations first: `The database is missing a migration; run npm run db:migrate.` with `Not applied yet: <names>.`. A missing ledger table counts as nothing missing, as today. Better Auth's own schema-check text is replaced by a column check of our own, against the snapshot below.
- **0005**: `db/migrations/0005_totp_last_step.sql`:
  ```sql
  -- The last TOTP time step accepted for this account, so a code works once. Nullable: older code ignores it.
  alter table "twoFactor" add column "lastAcceptedStep" bigint;
  ```
- **0006_oidc**: `db/migrations/0006_oidc.sql` adds `"oidcCode"`, `"oidcRefreshToken"` and `"oidcAccessToken"` (5.6) and changes no other table, so the TypeScript backend and the release before never read them, and an Instant Rollback past it is safe. Each row holds a hash of its code or token, never the value, and references `"user"` and `"session"` with `on delete cascade`, so a grant goes with its session or its user. A refresh token's `expiresAt` is its session's. Through those keys, deleting a session or a user now also deletes its grants' rows, and so waits for a grant or a revoke that holds them; both lock the user and the session first (5.6), so neither deadlocks with a delete. Each table has indexes on `userId`, `sessionId` and `expiresAt`, and the two token tables on `familyId` too. `MigrationCheck` doesn't list their columns, which only Better Auth's tables need; the ledger covers 0006 as it covers 0005.
- **0007_user_names**: `db/migrations/0007_user_names.sql`:
  ```sql
  -- An account's first and last name, which registration asks for and Settings changes; never unique, never an identifier. Nullable: older code ignores them, and the owner and earlier accounts have none until they set one.
  alter table "user" add column "firstName" text, add column "lastName" text;
  ```
  - The columns aren't in `MigrationCheck.EXPECTED_COLUMNS` or the snapshot, which hold Better Auth's schema; the snapshot test's rule for columns outside it covers them.
  - `AccountCheck`, which the gate shares, doesn't read them, so on a database without it the gate still opens its pages. `/api/me`, registration, the account routes and a `profile` grant's code exchange and userinfo (5.6) need them, and only the scripts check migrations, so `npm run db:migrate` runs before the deploy (docs/owner-sign-in.md, Set up step 4).
- **Rule for later migrations:** new tables are free. A new column on `user`, `session`, `account`, `verification`, `twoFactor`, `rateLimit` or `authEvent` must be nullable or have a default, because Better Auth's runtime schema check refuses required columns it doesn't write. Never drop, rename or retype a column.
  - A test compares the migrated schema with a committed snapshot of Better Auth 1.7.30's schema (tables, columns, types, nullability, defaults). It also asserts that every column outside the snapshot is nullable or has a default.
  - The snapshot was written once from Better Auth's `getSchema`, before the TypeScript tree was removed.
- **Concurrency:** every count is one atomic `UPDATE … RETURNING` or a conditional update, never read-then-write. The races the TypeScript tests pin are ported:
  - exactly the cap passes a budget;
  - one of 5 parallel finishes registers;
  - parallel wrong setup codes lose no count;
  - an invite is consumed once.

## 11. Cutover and rollback

Kotlin refuses some settings and stored values that TypeScript accepts, and a preview can't exercise the app host. So the switch goes in this order. Each step must pass before the next.

**Before the switch**

1. **Pause merges to main.** Turn off the Dependabot auto-merge workflow and merge nothing else until the bake ends. On Hobby, Instant Rollback reaches only the immediately previous production deployment (Vercel's Instant Rollback page, updated 2026-12-04), so the TypeScript deployment must stay the one right before Kotlin's.
   - Turn on **Prioritize Production Builds** in the project's Build and Deployment settings (all plans). Hobby runs one build at a time, oldest first, and Vercel builds every push to a branch, so Dependabot's previews queue too. The api service's build takes about 11 minutes when no Docker layer is reused (section 12). Vercel reused them on #61's deploys (2026-12-20): a change that left `backend/`, `contract/` and `db/migrations/` alone kept the native stage cached. Vercel keys its build cache on the Git branch: a build starts from the last successful build on its branch, and a new branch's first preview from the last production deployment's (Troubleshooting Build Errors, updated 2026-12-16). The deploys so far fit Docker layers following that key, which the docs don't say (section 16). If they do, a production build doesn't reuse a preview's layers (as on #58, whose production build rebuilt the native stage in full right after its preview had built the same tree), and a backend fix during the bake rebuilds the native stage in production, about 11 minutes, even after its preview built it. So does a build without the cache: Vercel keeps it for a month, and a Redeploy with **Use existing Build Cache** unchecked skips it. With the setting on, a production deployment (step 6, a fix, or the revert after the bake) waits only for the build already running. Instant Rollback builds nothing, so it never waits. (Vercel's Limits page, updated 2026-12-10, Managing Builds, updated 2026-12-16, and Vercel for GitHub, updated 2026-12-15.)
2. **Vercel's variables, in every environment** (Production, Preview, Development), checked by name in the dashboard:
   - no `VITE_API_BASE_URL` or `VITE_PUBLIC_CONTACT_EMAIL`, the two the pages read (section 12). Vercel's own `VITE_VERCEL_*`, which it adds to every Vite build and the dashboard doesn't list, are fine;
   - no `BETTER_AUTH_SECRETS` and no `BETTER_AUTH_TRUSTED_ORIGINS` (either turns sign-in off, H19);
   - no `HOST`, `SERVER_*` or `SPRING_*` (a `HOST` would override the image's `0.0.0.0`);
   - set `PORT=8080` and `TRUST_PROXY_HOPS=1` (7.5). Both are harmless to the TypeScript deployment: its functions don't read `PORT`, and 1 is already its `trust proxy` on Vercel.
3. **`npm run db:migrate`** (the Kotlin CLI) against the direct database URL applies 0005. The live TypeScript backend keeps working: the column is nullable, and Better Auth ignores columns it doesn't know. This also proves pgjdbc's TLS to Neon from the owner's machine.
4. **`npm run settings:check`**, with production's values in the shell (copied from the project's variables page; secrets typed at hidden prompts, as the owner scripts take them). It prints names and verdicts, never values. It runs Kotlin's `Settings` over every variable and prints each name with `ok`, `unset` or `refused: <reason>`. When the sign-in settings are complete, it then runs read-only database checks in a read-only transaction:
   - the migration ledger, which must hold every migration, 0005 included, since Kotlin reads and writes its column;
   - the count of values starting `$ba$` in `"twoFactor"."secret"`, `"twoFactor"."backupCodes"` and open invites' `setup`, which must be 0;
   - the count of accounts and open invites whose email fails the account email rule. It is expected to be 0, because such an account can't sign in today either. It is reported, not refused.

   Go on only when nothing is refused and the `$ba$` count is 0. Variables Vercel won't show again (sensitive ones) may be left out here; step 6 covers them.
   - **Refusals that turn sign-in off:** any of the four sign-in settings missing or bad; `DATABASE_URL` query parameters other than `sslmode` and `channel_binding`; `AUTH_OWNER_EMAIL` failing zod's rule; `BETTER_AUTH_SECRETS` or `BETTER_AUTH_TRUSTED_ORIGINS` set; U+FFFD in any of them.
   - **Refusals that stop the start:** a bad or empty `HOST` or `PORT`; an integer that isn't plain decimal; `PROFILE_*` out of format, out of range or in a future month; a `PROFILE_TIME_ZONE` that isn't an exact region ID; a `GITHUB_USERNAME` outside its pattern; a bad `SMTP_PORT` when SMTP is complete; U+FFFD in any other variable.
5. **A preview of the branch.** Every app-host rule needs `app.gahyki.com`, every www rule needs `www.gahyki.com`, and previews have no sign-in API (`src/hosts.ts`). A preview's host is neither, so it gets only the CSP for other hosts (`connect-src 'self'`) and serves `/sign-in` in place; www's and app's header rules and www's `/sign-in` redirect can't be seen there, nor at the staged deployment's URL (step 6). So a preview only shows these, checked in the owner's browser, which passes Deployment Protection:
   - Vercel accepts the two services and builds both (section 12);
   - the resume's routes, served by `web`, with the other hosts' CSP;
   - `/api/health`, with the 5.1 headers and a `Date`;
   - the contact form, but only when the Preview environment's `APP_ORIGIN` and `ALLOWED_HOSTS` include the preview's host. Otherwise it answers 403, as designed.
6. **A staged production deployment.** In the project's Environments settings, turn off "Auto-assign Custom Production Domains", then merge. The deployment builds with production's variables but gets no domain, so the TypeScript deployment stays live (Vercel's "Staging and promoting a production deployment"; not verified on Hobby, see section 16). At its unique URL:
   - `/api/health` answers. So the container starts with production's settings, and the runtime log's `Started:` line shows sign-in on and the expected features.
   - Give the deployment a second name with `vercel alias set <its unique URL> <a free name>.vercel.app` (Vercel's `vercel alias` page), open that name in the browser, and from its console run `fetch("/api/contact", {method: "POST", headers: {"Content-Type": "application/json"}, body: "{}"}).then(r => r.status)`. It gets 403 (a 415 means the Content-Type header was left out), and the log's `Host not allowed:` line must name the alias, not the unique URL. The line is written at most once a minute: if none shows, wait a minute and send the POST again. At the unique URL alone the visitor's Host and the deployment's own name are the same text, so only a second name shows the container is sent the Host the visitor used, which the app host's allowlist relies on. Then `vercel alias remove <that name>.vercel.app --yes`.
   - No path on the staged deployment reaches the database. Its URL and the alias aren't `app.gahyki.com`, so `vercel.json` sends `/api/me`, `/api/auth/…` and the app's pages to `web`, which has nothing under `/api`. The api service gets only `/api` and `/api/(health|age|github|contact)` there, and none of them reads the database (`/api/contact` stops at the Host check, and its limit is kept in memory). So the native image's TLS link to Neon is first seen by `npm run owner:check` right after the switch.

   If Hobby doesn't offer staging, the merge goes live at once, and these checks run first after it, with Instant Rollback ready.

**At the switch**

Promote the staged deployment; it isn't rebuilt. Sessions, pending sign-ins, invites and limits all carry over, and nobody needs to sign in again. A reset is allowed: `npm run owner:sign-out` signs the owner out, and `delete from "session";` signs out everyone. The PR says both.

**Right after the switch, on production**

The app host's paths first run on Vercel here. So these checks run at once, with Instant Rollback ready. If any of them fails, roll back.
- `npm run owner:check` passes. It is the first check of the container's connection to Neon. It signs in, checks a code, loads `/api/me`, then loads `/` as the owner and fetches the first `/assets/…` script it names (which catches a landing out of step with the static build). Then it signs out and checks the old cookie is refused.
- `npm run headers:check` passes. It reads `https://www.gahyki.com/`, `https://app.gahyki.com/sign-in` and the first `/assets/` script www's page names, on both hosts, and compares their headers with `vercel.json`'s `services.web.headers` through `src/hosts.ts`'s model: every value a rule sets must match, and a header a host rule sets must be absent where none sets it (so www never gets `X-Robots-Tag: noindex`). It is the first look at the web service's host rules, which only production's hosts match; if `has` conditions under a service didn't match, both hosts would quietly get `connect-src 'self'` and app's `/sign-in` would lose noindex. (`tests/config/headersCheck.test.ts` runs it against a fake production.)
- The landing at `/` loads in the browser.
- Two sign-ins from different networks (for example home Wi-Fi and a phone on mobile data) store different `"session"."ipAddress"` values, each the visitor's own address, not a proxy's. If they match, every visitor shares one limit bucket.
- The Firewall's rate-limit rule on `/api/auth/sign-in/email` (docs/owner-sign-in.md, Set up step 5) shows hits for those sign-ins. Vercel's Services page says the Firewall is set at the top level and applies across services. The check confirms it.
- A sign-in, a code and a sign-out each write a log row, and a second use of the same code is refused.
- The contact form gives 202, and owner:check's sign-in sent its owner alert.

**The bake, and rollback**

- Keep auto-merge paused and auto-assign off for a week. Then turn auto-assign back on in the Environments settings, and turn auto-merge back on.
- A week after the switch, check the usage page: Active CPU, provisioned memory, invocations, and Fast Origin Transfer.
  - With Services, every byte a service returns counts as Fast Origin Transfer, static files included (Vercel's Services pricing page). Hobby includes 10 GB a month. Past a Hobby allowance, deployments pause with 503 `DEPLOYMENT_PAUSED`.
  - If Fast Origin Transfer jumps, weigh a longer `s-maxage` on `/assets`, or keeping the static site outside the services.
  - An idle container costs nothing: "After all requests complete, the instance is paused, and no CPU or memory charges apply until the next invocation" (Fluid compute pricing page). It scales in after 5 minutes without traffic.
- During the bake, rollback is Instant Rollback to the TypeScript deployment.
- After any later production deployment, Hobby's Instant Rollback no longer reaches the TypeScript deployment. Rollback then means reverting the merge on main. Vercel builds the TypeScript commit in today's functions shape, and the migrated database still serves it.
- What the TypeScript backend finds after a rollback:
  - Every row Kotlin writes is in Better Auth's format, so the TypeScript backend reads it.
  - The extra column and the `global|/two-factor|…` limit rows are ignored. Those rows' `lastRequest` is their window's end, so Better Auth prunes them 60 s after that.
  - While on TypeScript, codes are not single-use. Back on Kotlin, a code TypeScript accepted could be used once more in its window. That gap is small and is noted here only for completeness.

## 12. Vercel shape

Checked in Vercel's docs on 2026-12-17:
- The Container runtime (page updated 2026-12-05) and Services (updated 2026-12-16) are both "available in Beta on all plans".
- A container listens on port 80, or on `PORT` from the project settings.
- It scales in after 5 minutes idle in production, then gets SIGTERM with a 30 s grace period.
- Function limits apply. On Hobby: 2 GB and 1 vCPU, 300 s, a 4.5 MB request body. Hobby can't change function memory.
- Services are billed as functions (Active CPU, provisioned memory, invocations), and every byte a service returns, static files included, is Fast Origin Transfer (Services pricing page, updated 2026-09-28). An instance is paused, and costs nothing, once its last request completes.
- The Firewall, Deployment Protection and redirects are set at the top level and apply across services (Services page).
- With `services`, top-level `functions`, `installCommand`, `buildCommand`, `outputDirectory` and `framework` are invalid and move into the services.
- Rewrites route with `destination: {service}` and accept `has`/`missing` host conditions. The service sees the original path. "Routing into a service is final."
- Services can have their own `headers` and `rewrites`.
- Hobby builds run on the Basic machine: 2 vCPU, 8 GB, 45 minutes at most.
- `Host` is the custom domain the visitor used, and `X-Forwarded-For` is overwritten by Vercel.

So the project becomes two services. vercel.json's host rules and CSPs stay, moved as below:

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "services": {
    "web": {
      "root": "./",
      "framework": "vite",
      "installCommand": "npm ci --include=dev",
      "buildCommand": "npm run build",
      "outputDirectory": "dist",
      "rewrites": [
        { "source": "/sign-in", "has": [APP], "destination": "/index.html" },
        { "source": "/((?!api(?:/|$)).*)", "missing": [APP], "destination": "/index.html" }
      ],
      "headers": [ "today's five header rules, unchanged" ]
    },
    "api": { "root": "./", "runtime": "container", "entrypoint": "backend/Dockerfile" }
  },
  "redirects": [ "today's two redirects, unchanged" ],
  "rewrites": [
    { "source": "/", "has": [APP], "destination": { "service": "api" } },
    { "source": "/(index\\.html)", "has": [APP], "destination": { "service": "api" } },
    { "source": "/api/auth/(.*)", "has": [APP], "destination": { "service": "api" } },
    { "source": "/api/oauth2/(.*)", "has": [APP], "destination": { "service": "api" } },
    { "source": "/api/me", "has": [APP], "destination": { "service": "api" } },
    { "source": "/api/(health|age|github|contact)", "destination": { "service": "api" } },
    { "source": "/api", "destination": { "service": "api" } },
    { "source": "/sign-in", "has": [APP], "destination": { "service": "web" } },
    { "source": "/assets/(.*)", "destination": { "service": "web" } },
    { "source": "/(favicon\\.svg|robots\\.txt)", "destination": { "service": "web" } },
    { "source": "/((?!api(?:/|$)).*)", "has": [APP], "destination": { "service": "api" } },
    { "source": "/(.*)", "missing": [APP], "destination": { "service": "web" } }
  ]
}
```

Here `APP` stands for `{"type":"host","value":{"eq":"app.gahyki.com"}}`.
- The legacy `routes` entry goes away. It only beat the filesystem for the app's `/`, and in services mode the rewrites decide first.
- On www, `/api/auth/*`, `/api/oauth2/*`, `/api/me` and other unknown `/api/*` paths reach `web`, whose fallback skips `/api`, so they get the static 404, as today. OpenID Connect's issuer is the app host's, so its routes are needed there alone (`tests/config/vercelConfig.test.ts` pins both hosts).
- `/(index\\.html)` and `/(favicon\\.svg|robots\\.txt)` keep their dots inside a group, the only form `src/hosts.ts`'s `vercelSource` reads (it refuses `/index.html`, and a test pins that).
- Three readers of vercel.json change with it: `vite.config.ts` (its header rules now come from `services.web.headers`, and the top-level rewrites now have `{service}` destinations), `ui-tests/helpers.ts` (`deployedCsp` reads `services.web.headers`), and `tests/config/vercelConfig.test.ts` (section 14). `src/hosts.ts` gets `{service}` destinations, with its own test.

**The image** (`backend/Dockerfile`, build context the repo root, every base pinned by digest):
1. `node:26-alpine` stage: `npm ci --include=dev`, then `vite build`. That gives `dist/index.html`, the gate's one file. It copies only what that is built from: `index.html`, `src/`, `tsconfig.json`, `vercel.json` and `vite.config.ts`. `src/style.css` limits Tailwind to `index.html` and `src/`, so this build and the web service's, which sees the whole repository, read the same class names (item 38 of section 9).
2. `ghcr.io/graalvm/native-image-community:25.0.2` stage: `ENV LANG=C.UTF-8 LC_ALL=C.UTF-8`, which fixes how the binary decodes its settings (7.6), then `backend/gradlew --no-daemon help` on the build's own files alone (the wrapper, the `*.gradle.kts` files, `gradle.properties` and `backend/gradle`), so the Gradle distribution and the plugins it verified stay in a cached layer until one of those files or the builder image changes. `help` makes the build's first requests to Maven Central, and on CI the first one failed now and then (2 of 35 docker jobs from 2026-12-18 to 12-21, each passing on a re-run; Gradle then reports the Kotlin plugin as not found and drops the cause), so the step runs `help` up to three times, 20 s apart, and fails if all three fail. Within each try a fetch gets the retries of section 2; the three tries add a failed DNS lookup, which Gradle doesn't retry, and an outage longer than those retries. A missing plugin, a build-file error or an artifact that fails verification fails every try (checked: a version that doesn't exist, a changed marker POM and an unreachable Maven Central each failed all three). Each try writes `help --info` to `help.log`, and a failed try prints the log's `Failed to get resource` (an HTTP status), `Resource missing` (a 404), `I/O exception` and `Exception in thread` (the wrapper failing to fetch the Gradle distribution) lines and Gradle's error. The passing try prints only its `Failed to get resource` and `I/O exception` lines, so a fetch that passed only on Gradle's retries shows, without the 404s a passing `help` has too (each plugin marker's jar). A try that hangs prints nothing until the build's timeout (20 minutes in CI's docker job). Checked against a local Maven Central: a marker POM answering 500 printed its status, a reset printed its `SocketException`, and a failed DNS lookup prints only Gradle's error, since no log level names it, `--debug` included; with the new retries, the marker POM answering 429 three times, or reset twelve times, passed on the first try, which printed its 429 or reset lines, and a clean run printed nothing. The same step then removes `help.log` and the `backend/.gradle` and `backend/build` it made: `backend/.gradle` holds the hashes `help` checked, which Gradle reuses for a file whose size and mtime stay, so without it `nativeCompile` hashes and verifies every artifact again, as on main (checked: a cached plugin `.jar`, `.module` or `.pom` changed in place with its size and mtime kept fails `Dependency verification failed`; with `backend/.gradle` kept, the `.module` and `.pom` passed). The layer cache itself is trusted, as main's `nativeCompile` layer already is: the wrapper distribution in it is checked against `distributionSha256Sum` only when `help` downloads it (checked: once installed, a wrong `distributionSha256Sum` still runs). Then the rest of `backend` and `backend/gradlew --no-daemon nativeCompile`, with dependency verification on and the native-image heap capped so it fits the Basic machine. It first copies an empty file the spa stage writes last, so it starts only after spa and the build's peak memory is native-image's alone; the file never changes, so a page change keeps this stage cached (checked: a change under `src/` rebuilt spa and reused the native stage).
3. Runtime: a distroless glibc base as the `nonroot` user, holding the binary and `dist/index.html`. `ENV HOST=0.0.0.0 PORT=8080 LANG=C.UTF-8`. Health check `["/app/theweb","health"]`. `HOST=0.0.0.0` is the container's own interface. Local runs publish it on 127.0.0.1 only (compose and the docs).
   - A default GraalVM CE 25.0.2 native executable links `libz.so.1` dynamically, and `gcr.io/distroless/base-debian12` has no zlib (both checked with `ldd` and an export of the image). So the native stage builds with `--static-nolibc` (mostly static, the shape GraalVM documents for distroless base), which needs static zlib in the builder. If the builder has none, the runtime stage copies `libz.so.1` from a pinned Debian 12 stage instead. The image smoke run catches either mistake, because the binary wouldn't start.
   - Checked on 2026-12-18: the builder (`ghcr.io/graalvm/native-image-community:25.0.2`, Oracle Linux 10.1) has `/usr/lib64/libz.a`, so `--static-nolibc` links zlib in. The binary then needs only `libc.so.6` (newest symbol `GLIBC_2.34`; Debian 12 has 2.36), and the Debian 12 zlib stage isn't needed. The image is 138 MB; the binary is 116 MB, with libawt and a few small `.so` files the build writes next to it, copied along, except `libawt_xawt.so`, which needs X11 libraries distroless doesn't have, so it could never load.
   - Measured at the Basic machine's size. First nativeCompile alone, under `docker run --cpus 2 --memory 8g` with an empty Gradle home: Gradle 5 min 33 s in all, native-image 4 min 15 s, its peak RSS 4.77 GB. Then the whole `docker build` as Vercel runs it, under a buildx builder held to 2 CPUs and 8 GB (2026-12-18, on a busy machine, with native waiting for spa): 10 min 39 s in all, of which Gradle 9 min 16 s and native-image 6 min 57 s, its peak RSS 6.10 GB; the builder's cgroup reached 8 GB with page cache and was trimmed, with no OOM kill. So it fits 45 minutes and 8 GB, with about 1.9 GB of room. Whether Vercel builds the web service on the same machine at the same time isn't known (section 16).
   - The native image's trust store at run time: checked by the smoke run. Its default (the build JDK's) refuses the stub's throwaway certificate, and `-Djavax.net.ssl.trustStore` given to the binary at run time replaces it, so STARTTLS to the stub then sends. Neon, the SMTP server and GitHub use public CAs, which the default trusts.
   - Both hosts on the image, checked locally: the image run on 127.0.0.1 with production's `BETTER_AUTH_URL`, `APP_ORIGIN` and `TRUST_PROXY_HOPS=1` against a local Postgres, and sent `Host: www.gahyki.com` and `Host: app.gahyki.com`. Health, age and `/api/me` answer alike on both; a POST with a Host outside the default allowlist, a missing Origin or the other host's Origin gets 403; signed out every gate path is a 302 to `/sign-in`; with a signed session cookie `/` is the web build's `index.html` byte for byte under the app CSP, `/sandbox` and its script loaded (the sandbox went in item 50), `/sign-in` and `/void` are 404, and sign-out ends it; the sign-in log takes `X-Forwarded-For`'s entry. The gate gives the same answers whatever the Host, so only vercel.json's rewrites keep www's paths off it. The smoke run passes on the same image.

The landing page at `/` must be the same bytes as the `web` service's `/sign-in` page, and the two are built separately. So:
- `vite.config.ts` refuses a build when `VERCEL` is set and `VITE_PUBLIC_CONTACT_EMAIL` or `VITE_API_BASE_URL` is set, even empty. Their values move into the committed defaults. These are the only `VITE_` names the pages read (a test reads `src/` for them); Vercel adds its own `VITE_VERCEL_*` names to every Vite build (its framework environment variables), which the pages don't read, so the guard lets those through (a test builds with them set).
- CI builds the SPA on the runner and in the Docker `spa` stage, and compares `dist/index.html` byte for byte.
- owner:check fetches the landing's script after deploys (section 11).

`.dockerignore` adds `backend/build`, `backend/.kotlin` and `**/.gradle`, and leaves out `.env` files in every directory, not just the root, since the native stage copies all of `backend`.

Vercel reuses the image's layers from the last build on the same branch, as far as the deploys so far show (section 11 step 1). Checked on 2026-12-20: for #61's production deploy, a change under `src/` and `ui-tests/` (neither reaches the native stage), the build log shows `--> Using cache` on the nativeCompile step, and the deployment took 57 s. Its builder prints `STEP n/m:` lines, not BuildKit's `CACHED`.

**Fallbacks** if a preview shows a problem:
- If a native build doesn't fit the Basic machine (memory, or 45 minutes), the image runs the JVM with a Java 25 AOT cache made in a training run during the Docker build. That gives a slower cold start (about 1 to 3 s, not measured yet), with nothing else changed.
- If Vercel refuses two services with the same root, CI builds the image and pushes it to Vercel's registry, and the `api` service uses `image`. That needs a Vercel token in CI, which is the owner's call.

## 13. Owner scripts (CLI)

- The npm script names stay: `db:migrate`, `owner:create`, `owner:reset`, `owner:check`, `owner:sign-out`, `owner:invite`, `owner:role`. Added: `settings:check` (section 11), and `oidc:key` and `oidc:client` (below). Each runs `sh backend/bin/theweb <command>` on the JVM, which a test pins for every command. The owner needs Java 25 (mise) and `npm run build:api`, run again before each `db:migrate`: it applies the migrations in the build, so an old build skips a new one.
- `db:generate` is dropped: migrations are written by hand now, as 0004 already was.
- Prompts, messages, usage texts and exit codes are the TypeScript scripts', except for the changes below. They include:
  - hidden input (`Console.readPassword`), with no trimming of passwords;
  - `Error: <message>` with exit 1;
  - the yes/no loop;
  - the sign-in record JSON;
  - the typed-email confirmation;
  - the live check's host confirmation, refusal of `NODE_TLS_REJECT_UNAUTHORIZED=0` and http rules, user agent `TheWeb owner live check`, the Date-header clock, and its results.
- The terminal rule: a script asks only when Java gives a Console, which needs stdin and stdout both on a terminal. Off one (input or output piped or redirected), settings come from the shell alone, and owner:create, owner:reset and owner:check, which always ask, stop before reading any setting with `Error: Run this on a terminal, with neither its input nor its output piped or redirected: it needs to ask questions.`. TypeScript read their answers from piped stdin, and asked on a terminal with stdout piped. db:migrate, settings:check, owner:sign-out, owner:invite and owner:role still run off a terminal on exported settings.
- The locale: how the JDK decodes typed text depends on the terminal's locale. Under `LC_ALL=C`, each non-ASCII byte becomes U+FFFD, so owner:create would quietly hash another password than the one typed (checked on Temurin 25.0.5). So the CLI refuses to prompt unless both `Console.charset()` (stdout.encoding) and stdin.encoding are UTF-8, with `Error: Set a UTF-8 locale (for example LANG=C.UTF-8) and run this again.`, and writes nothing (H28). New passwords typed at the CLI follow H9.
- Ctrl-C is a SIGINT in the terminal's line mode: at a prompt or at the live check's wait, it ends the script through its closing lines, then `Stopped.` and exit 1; anywhere else it prints `Stopped.` and exits 1 at once. TypeScript was killed by the signal.
- The QR code comes from ZXing: the same 4-module border, two rows per line, the same ANSI cells. It must decode back to the URI and fit 80 columns (level M, or L when M doesn't fit, or none).
- New:
  - Enrollment stores the accepted step (H12), in direct SQL with no temporary session, and the owner is created, or reset, in one transaction. owner:reset's new owner row keeps the old one's first and last name.
  - The live check reads the last accepted step right after the password step and sends a code from a later step, printing `Waiting for the next code (up to 30 s).` when it waits. The wait can reach 60 s on owner:check and 180 s after setup if this computer's clock was ahead, and the message names it. It refuses longer waits, saying how long until a code works: a stored step more than 300 s ahead of this computer's clock sends nothing, and one more than 180 s ahead of production's sends the password but no code.
  - The live check loads `/` and its first `/assets/` script (7 requests, was 5). A sign-in answer whose `twoFactorMethods` lacks `"totp"` stops it before any code is sent.
  - The live check also refuses the JDK setting `jdk.internal.httpclient.disableHostnameVerification` (from `JAVA_TOOL_OPTIONS` or `JDK_JAVA_OPTIONS`), which turns off the certificate's host check. Its 'Can't reach' reasons use Java's words (`host not found`, `connection refused`, `no answer in 30 s`).
  - `settings:check`: section 11, step 4. It reads only, prints names and verdicts and never values, and exits 1 with `Not ready: ...` when a setting is refused, a `$ba$` value exists, the stored data wasn't read (the sign-in settings aren't all set), the database has no migration ledger or lacks Better Auth's columns, or any migration is unapplied. Database errors print a fixed reason and the SQLState, never pgjdbc's text.
  - owner:create needs the new email rule for the owner's email, because it makes the account. owner:reset, owner:check and the other scripts name an existing account, so they use the account rule. An email argument is checked before it is lowercased, so the Kelvin sign is refused.
  - Commands that take no arguments refuse extra ones with `Usage: npm run <command>`.
  - `oidc:key` prints a new RSA-2048 key in PKCS#8 PEM for `OIDC_SIGNING_KEY`, with its key id. `oidc:client <id> <redirect-uri>...` checks the id and 1 to 5 redirect URIs by `OIDC_CLIENTS`'s rules (http only with a note that it is for local runs), then prints a new client secret (32 random bytes, base64url) once and the client's `OIDC_CLIENTS` entry, which holds only the secret's SHA-256. Both read no setting and no database, say to store the values in Vercel as Production-only, sensitive variables and to clear the scrollback (`oidc:client` also to keep the `OIDC_CLIENTS` array in a password manager, since a rotation or another app needs it), and refuse to run off a terminal (input or output piped or redirected), so a secret never lands in a file or a log: `Error: Run this on a terminal, with neither its input nor its output piped or redirected: it prints a secret, which belongs in Vercel, not in a file or a log.`
  - A setting holding U+FFFD is refused (H28), and `DATABASE_URL` query parameters other than `sslmode` and `channel_binding` are refused.

## 14. Tests

**Kotlin harness** (`src/test/kotlin/…/support`):
- **Database.** A real Postgres from `TEST_DATABASE_URL`:
  - each test class makes `test_<12 hex>` on that server (localhost or 127.0.0.1 only), applies all migrations or the first n, and drops it `with (force)`;
  - without `TEST_DATABASE_URL` the database tests are skipped, unless `CI` or `GITHUB_ACTIONS` is set, when they fail;
  - locally: `docker run --rm -d --name <unique> -e POSTGRES_PASSWORD=<random> -p 127.0.0.1::5432 postgres:17-alpine`, read the port with `docker port`, and never print the password.
- **App under test.** The real app on a random 127.0.0.1 port, with test beans for the clock (a settable clock), budgets, the GitHub upstream, the mailer (recording), the event sink (recording), and a data source switch that can fail or count calls. Test beans come in through `@TestConfiguration` and `@Primary`, never by bean overriding (section 3.1).
- **Clients.** A JDK HTTP client with a cookie jar that drops cleared cookies, plus a raw socket client for exact Host headers and odd paths.
- **Other helpers:** a log capture appender, row readers, fixtures that write accounts and sessions in Better Auth's format, a TOTP code helper with an explicit step, and a scan of all rows and log lines for secrets. The scan looks for the plain secrets and also for their stored forms in log lines: password hashes, ciphertexts, session tokens and emails (H27).
- **OpenID Connect** (5.6): `TestKeys` makes one RSA key per run and client secrets of `oidc:client`'s shape; `oidc.OidcHarness` starts a signed-in app with two clients (one with two secrets, as in a rotation, one whose redirect URI holds a query), a new forwarded address per request, and readers for the JWKS key and an ID token, checked with the JDK. `integration.OidcEndToEndTest` takes a relying party that asks for `openid email profile` through registration, the detour through `/sign-in`, the code, the tokens, userinfo (both with the names registration took), a refresh and TheWeb's sign-out, then scans rows and logs for every code, token, secret and the key, and logs for the names.

**Ports of the TypeScript `tests/`**, by package:
- **http, config, db, limits, account, health:** `health.test.ts`; `signInBudget.test.ts`; `authSchema.test.ts` (as the snapshot test); `migrationsPostgres.test.ts` (ledger, lock timeout, 0003 with two accounts, 0004 roles, the additive rule, the docs' SQL by regex); the settings part of `auth.test.ts`; the route-table parts of `auth.test.ts` and `registration.test.ts`; the account-check part of `accountGate.test.ts`.
- **auth:** the rest of `auth.test.ts`, `authPostgres.test.ts`, and the sign-in half of `registrationLog.test.ts`.
- **registration:** `registration.test.ts`, `registrationPostgres.test.ts`, `inviteStore.test.ts`, and the register half of `registrationLog.test.ts`, against a recording event sink.
- **site and gate:** `appGate.test.ts`, `appPages.test.ts`, the `/api/me` part of `accountGate.test.ts`, `age.test.ts`, `github.test.ts`, `contact.test.ts`.
- **cli:** `tests/scripts/*` (the PTY tests keep `pty.py`, moved to `backend/src/test/resources`) and the script parts of `migrationsPostgres.test.ts`.
- **integration:** end-to-end tests across packages: register then sign in with TOTP and with a backup code; the register log rows against the real sink; the CLI invite against the real store; `tests/config/*`.

Tests change wherever section 9 changes behaviour. Each one notes the hardening id.

**Dropped**, because they test Better Auth's internals:
- Better Auth's own route allowlist (replaced by the route-table tests);
- the `createSession` marker (replaced by H16's test);
- `getSchema` equality (replaced by the snapshot);
- "the release before still runs" through `betterAuth()` (replaced by the snapshot plus a one-off run of the TypeScript suite against a database migrated to 0005, done once before the TypeScript tree goes);
- `codeStepUserOf` and `roleOf` on the handler's request (covered through HTTP);
- memory-adapter fault proxies (replaced by the data source switch and `check (false) not valid` constraints);
- `db:generate`.

**Playwright** (the black-box spec):
- **Dev API** for every group: `sh backend/bin/theweb serve` with `PORT=3001` and `ALLOWED_HOSTS=127.0.0.1`. Sign-in stays off, so `/api/me` answers 503 at once.
- **App-host group:** `java -cp 'backend/build/test-server/lib/*' com.gahyki.theweb.fixture.AppHostFixtureKt`. It:
  - makes a fresh database from `TEST_DATABASE_URL` and migrates it;
  - starts the real app in its JVM on 127.0.0.1:3002, with test beans for budgets (10000) and a GitHub upstream that always fails;
  - creates the owner and enrolls TOTP with the code for step T−1;
  - writes `test-results/app-host-owner.json` (0600, create-new);
  - serves `POST /test-only/member`, `/test-only/invite` and `/test-only/premium-invite` on 127.0.0.1:3003. Members register through the real HTTP steps with the step T−1 code, `x-forwarded-for: 10.255.x.y`, `origin: APP` and the names `Test` and `Member`, which `/test-only/member` also returns; the landing shows them as "Test Member", which no spec's exact text (an email, Member, Premium, Owner) matches. `POST /test-only/role` with `{"email","role"}` moves a member or premium account to the other role, as `owner:role` does.
  - turns OpenID Connect on: with `OIDC_SIGNING_KEY` and `OIDC_CLIENTS` from its environment when either is set (as a run of the Archive through TheWeb sets them), else with a new key and one client, `test-app`, whose secret and redirect URI it writes to `test-results/app-host-test-app.json` (0600). That redirect URI is its own `GET /test-only/callback`, which answers 200, so the browser stays on the URL that holds the code, `state` and `iss`. `ui-tests/app-host/oidc.spec.ts` takes a member through the detour and back to it, signed out and signed in (by authorize, and by a `/sign-in#continue=` page that loads signed in), shows the page while it leaves and a kept page coming back as the landing, a refused `#continue=` value, and an invite added to authorize's `#continue=` value, which goes unread: the sign-in form, then the refusal.
  - has its own tests, `fixture.AppHostFixtureTest`, which Gradle's `testServerTest` runs in `check`: OpenID Connect settings from the environment are passed on as they are, the test app is made only when neither is set, and `POST /test-only/role` moves a member or premium account to the other role and changes nothing else.
- **Spec changes** replay refusal needs: one shared `nextCode(key, send)` in `ui-tests/app-host/appHost.ts` keeps the last step used per key in a file under `test-results/`, which every worker, repeat and retry shares (the owner is one account for all of them), and hands `send` a code for the earliest step the server will still accept, waiting for the next step when needed and adding that wait to the test's timeout. It holds a lock on the key (a directory only one process can make) until `send` returns, since the server refuses a step at or before the last one it took, so codes must reach it in order. The `signIn` and `register` helpers use it, and so does `register.spec.ts`'s first test through `verifyCode`, which types its own code a few seconds after registering; with codes single-use, that sign-in would get 401 INVALID_CODE on most runs. A ledger per worker isn't enough, since the owner is one account for every worker: with one, `--repeat-each 3 --workers 3` on the owner's test failed 2 of 3.
- **Other spec changes:** `ui-tests/helpers.ts` reads the CSPs from `services.web.headers`; `accounts.ts` adds the fixture's port for the invite makers.
- **Startup order:** Playwright starts its web servers one after another, and the fixture starts before the app-host preview builds `build/ui-app-host`. The gate loads a build on first use and again when it changes (5.5), so the order doesn't matter.
- **Native run:** in CI, the fixture's `smoke` mode prepares a database and runs against the native binary (or the image) with default budgets and with sign-in configured: register (with names), sign-in, code, `/api/me` (with the names), the gate's `/`, OpenID Connect (discovery, the keys, authorize while signed in, its 302 read and not followed, the code at the token endpoint with client_secret_basic, the ID token's RS256 signature checked in the fixture's JVM, userinfo, a refresh and revoke, after which the refresh token and the access token are refused), health, contact 415 and 403, a contact send to a 127.0.0.1 SMTP stub that offers STARTTLS with a throwaway certificate, which must answer 202 and arrive with `CONTACT_FROM`'s non-ASCII name intact, and last, a first name with a non-ASCII letter saved and read back, then the account's deletion, after which `/api/me` answers 401. No `LANG` is passed, so the image's own decoding is what runs (7.6); the docker job also checks the image's `User` and `Env` with `docker image inspect`. The binary trusts that certificate through `-Djavax.net.ssl.trustStore`. This catches a bean the AOT build left out (section 3.1) and missing native metadata for Angus Mail and pgjdbc. It runs as `AppHostFixtureKt smoke -- <command that serves the app>`: the fixture makes the database, the owner, an invite, the stub, an OpenID Connect key and a client secret (never printed), starts the command with the app's settings in its environment (`SMOKE_PORT`, default 3002; the stub's trust store in `SMOKE_DIR`), runs the steps, and stops it. CI's command is `docker run --network host` on the image with each setting passed by name; `tests/config/workflows.test.ts` checks that it passes every setting `Smoke.kt` sets. CI's native-smoke job runs it, OpenID Connect steps included, so the key's parsing and the ID token's RS256 signing are checked in the native image.

## 15. CI

- **`ci.yml`** runs every check, so Dependabot's auto-merge, which waits for the CI workflow, waits for the backend's tests too, as it did when they ran in `npm test`:
  - `backend-tests`: `actions/setup-java` with Temurin 25, Gradle wrapper validation, the Postgres step (password from `openssl rand -hex 16`, masked, 127.0.0.1 only), then `backend/gradlew -p backend --no-daemon check` with `CI` set (dependency verification runs on every resolve), which runs the backend's tests and the fixture's own (`testServerTest`). `tests/config/workflows.test.ts` pins that this job runs `check` in CI, and `tests/config/dependencyVerification.test.ts` that verification stays on: both checks on in the metadata, no trusted artifacts, and none of the switches it knows of (a mode other than `strict`, `disableDependencyVerification()`, `-F`, `--write-verification-metadata`, an init script) in the build scripts, `gradle.properties`, `ci.yml` or the Dockerfile.
  - `backend-build` runs `npm run build:api`'s Gradle command once (it doesn't set up Node) and uploads the jar, the install directory and the test-server lib as an artifact;
  - both backend jobs use a Gradle cache keyed on the build files. When another build file changes, it falls back to the newest copy with the same verification metadata, from this branch first, then main. When the metadata changes, `~/.gradle/caches` starts empty, so verification sees a fresh resolve then. The cache itself is trusted, as the image's layer cache is (section 12): dependency verification checks every artifact the build resolves, but a restored copy can change which ones those are, and Gradle checks the files it made itself (compiled build scripts, the version catalog's accessors, the plugin jars it rewrote) only against hashes in the same copy. So a copy is only as trustworthy as the runs that wrote it. The wrapper distribution, cached on its own, is checked only when downloaded. On failure both jobs upload Gradle's dependency-verification report, which says why an artifact failed; the console doesn't by default. The docker job runs Gradle inside `docker build`, so it has no report to upload, and its log names a failed artifact but not the reason. Like the UI jobs, the backend jobs use the runner's Temurin 25 and keep no JDK cache;
  - the UI matrix stays on one line; each UI job adds Java 25 (runtime only) and downloads backend-build's artifact instead of building;
  - the app-host job adds the Postgres step;
  - each Postgres step (backend-tests, app-host and native-smoke) pulls `postgres:17-alpine` first, up to three times, 20 s apart, since Docker Hub has failed a single request (a 502 on 2026-12-13), and fails if all three fail; then `docker run --pull=never` starts the image it pulled without asking the registry again. `tests/config/workflows.test.ts` runs each step's script with a stub docker;
  - the UI jobs keep the system packages Playwright installs (fonts mostly, which the Ubuntu mirror once sent at 50 kB/s) in a `playwright-debs` cache keyed on `package-lock.json`, falling back to the newest copy. apt takes a file of the right size in its archive folder as downloaded without checking its hash, so the step updates apt's index and copies a cached `.deb` in only when its sha256 is the one the index lists for the package and version its name gives (the runner's `amd64v3` files are listed as `amd64`); the rest are dropped and downloaded again, and what apt then holds is what the cache saves. So a cached file passes only the check a fresh download gets, against apt's index. The browser cache in the step before has no such check: the Chromium it restores runs as it is. The fallback carries files into each new key, so clearing the cache by hand means deleting every `playwright-debs-*` entry. `tests/config/workflows.test.ts` runs the step's script with stub apt and npx;
  - the `docker` job is `docker build -f backend/Dockerfile .` plus the SPA byte comparison; the native smoke run has its own job, using the image the docker job saves as an artifact, and its `docker run` takes every setting the fixture makes by name, `OIDC_SIGNING_KEY` and `OIDC_CLIENTS` included;
  - each timeout is about twice the job's measured time, noted in the workflow;
  - `npm test` runs `tests/src` and `tests/config`.
  - Which checks a human PR needs is a branch-protection setting. If only `ui-tests` is required, add `backend-tests` there at the cutover.
- **Dependabot:**
  - adds `gradle` for `/backend` and `docker` for `backend/Dockerfile`;
  - replaces the npm `auth` group (no Better Auth or pg left) with `totp-qr`, lean-qr alone, since it draws TOTP secrets: `minor-and-patch` excludes it, so nothing merges it on its own. `tests/config/dependabot.test.ts` pins that, with the auto-merge workflow's branch tests read from its `if:`;
  - puts the libraries that guard sign-in in their own Gradle group, `backend-security`: the Spring Boot plugin and BOM (they bring Spring Security, Tomcat, pgjdbc and Angus Mail), Bouncy Castle and java-otp. Its name doesn't contain `minor-and-patch`, so the auto-merge workflow never merges it. `tests/config/dependabot.test.ts` pins that.
  - A Gradle update PR fails verification only when a new artifact has neither a trusted signature nor a sha256 in the metadata, such as one signed by a new key or not signed at all. One signed by a key already trusted for its group passes as it is, and its backend jobs fall back to main's Gradle cache. For each update the owner regenerates the metadata from an empty Gradle home with the tasks CI and the image run, `nativeCompile` included (the README's recipe; the committed files were regenerated so on 2026-12-18, and its sha256 pass added on 2026-12-21). In pgp mode Gradle trusts whatever key signed a new artifact, so the README says: before committing, compare every new or changed trusted key and keyring entry with the fingerprints the project publishes, and write the reason for any new key in the commit message.

## 16. Not verified yet

Each is checked at the cutover step named; until then nothing relies on it.
- Whether Vercel accepts two services with the same root (`./`). (Preview, section 11 step 5; fallback in section 12.)
- Whether top-level `headers` would also apply to service answers. They sit under `web`, so either way the container's answers carry only its own headers. (Preview.)
- Whether Vercel passes project variables into Docker builds. Nothing needs them.
- Which system variables a container gets (`VERCEL` among them). The project sets `TRUST_PROXY_HOPS=1` explicitly, so it doesn't depend on `VERCEL`. (Section 11 step 2.)
- Whether `X-Forwarded-For` reaching a service holds the visitor's address. (Right after the switch: two networks give two `ipAddress` values.)
- Whether the container sees the visitor's `Host`. (A second name for the staged deployment, section 11 step 6.)
- Whether the Firewall's rate-limit rule still covers `/api/auth/sign-in/email` once it is routed to a service. Vercel's Services page says the Firewall applies across services. (Right after the switch: the rule shows hits.)
- Whether production ever set `BETTER_AUTH_SECRETS` or `BETTER_AUTH_TRUSTED_ORIGINS`, and whether any `$ba$` value exists. (`settings:check` and the dashboard, section 11 steps 2 and 4.)
- Whether Hobby offers staged production deployments ("Auto-assign Custom Production Domains" off). Vercel's page doesn't limit it to a plan. If it doesn't, the merge goes live at once and step 6's checks run first. (Section 11 step 6.)
- The native build's time and memory on the 2 vCPU, 8 GB Basic machine. The whole `docker build` under a 2-CPU, 8 GB builder took 10 min 39 s with native-image's peak RSS at 6.10 GB (section 12). Still open: whether Vercel builds the web service on the same machine at the same time, and how it counts memory. (Preview build logs, section 11 step 5; fallback in section 12.)
- Whether a non-root container can bind port 80 on Vercel. The project sets `PORT=8080` instead.
- pgjdbc's `verify-full` with the JDK trust store, and SNI, which Neon needs, from the native image on Vercel: pgjdbc 42.7.15 opens TLS with `createSocket(socket, host, port, true)` (read with javap), so the JDK sends the host as SNI, and `db:migrate` proves the JVM path from the owner's machine (section 11 step 3). Whether Neon's CA is in the native image's built-in trust store, and Vercel's path to Neon, are first seen by owner:check right after the switch, since no path on the staged deployment reaches the database (section 11 step 6).
- Whether `has` conditions combine with `{service}` destinations exactly as in the docs' example. (Right after the switch, since only production has the app host.)
- How Vercel's CDN treats `s-maxage` on container answers. (Preview: `/api/github`'s `x-vercel-cache`.)
- Fast Origin Transfer and invocations after the move. (A week after the switch, section 11.)
- CI job times with Java, Gradle and the native build added: measured locally only; the numbers and timeouts are in `ci.yml`. (The first CI runs.)
- Whether Docker layers live in the build cache Vercel keys on the Git branch. The deploys so far fit it (section 11 step 1); the Troubleshooting Build Errors page's list of what is cached doesn't name them. Also why f1deec4's production redeploy on 2026-12-20 took 11 min 9 s, as long as a full native build, for the commit it had built on 2026-12-18; a Redeploy with **Use existing Build Cache** unchecked would explain it. (The deployment's details in the dashboard.)
- UNVERIFIED: the cold start with OpenID Connect on. Reading the key at start makes and checks one RSA signature; its time on the native image and on Vercel isn't measured. (The runtime log's `Started:` line after the first deploy with the settings.)
- UNVERIFIED: whether Vercel keeps the line breaks of a multi-line `OIDC_SIGNING_KEY`. One written with a literal `\n` for each is read the same, and a test pins that. (The runtime log's `Started:` line ending `OpenID Connect on.` after the deploy that sets it, then discovery and JWKS on production.)
- UNVERIFIED: that `/api/oauth2/*` on the app host reaches the api service on Vercel; only production has the app host, as for the other `has` rules. (Right after the deploy that sets the settings: discovery and JWKS answer on `app.gahyki.com` and 404 on `www.gahyki.com`.)
- UNVERIFIED: that the landing's Archive card signs an owner or premium account in to the Archive with one click in production; no deploy has shown it. (Once OpenID Connect is on here and the Archive is set up: `https://archive.gahyki.com/api/auth/sign-in`, opened signed out, answers 302 to `https://app.gahyki.com/api/oauth2/authorize?…`. A JSON 503 there means the Archive couldn't read the discovery document, and its runtime log's `Sign-in couldn't start:` line says why. Then the card, as a premium account.)
