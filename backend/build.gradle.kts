import org.gradle.api.tasks.testing.logging.TestExceptionFormat

plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.spring)
    alias(libs.plugins.spring.boot)
    alias(libs.plugins.graalvm.native)
    application
}

group = "com.gahyki"
version = "0.0.0"

kotlin {
    jvmToolchain(25)
    compilerOptions {
        freeCompilerArgs.addAll("-Xjsr305=strict")
    }
}

// The application plugin's main class is the CLI's; the server's jar, AOT run and native image use this one.
val serverMain = "com.gahyki.theweb.MainKt"

val testServer: SourceSet = sourceSets.create("testServer") {
    compileClasspath += sourceSets.main.get().output + sourceSets.test.get().output
    runtimeClasspath += sourceSets.main.get().output + sourceSets.test.get().output
}

configurations[testServer.implementationConfigurationName].extendsFrom(configurations.testImplementation.get())
configurations[testServer.runtimeOnlyConfigurationName].extendsFrom(configurations.testRuntimeOnly.get())

kotlin.target.compilations.named("testServer") {
    associateWith(kotlin.target.compilations.getByName("main"))
    associateWith(kotlin.target.compilations.getByName("test"))
}

val testServerTest = tasks.register<Test>("testServerTest") {
    description = "Runs the Playwright fixture's own tests."
    group = "verification"
    testClassesDirs = testServer.output.classesDirs
    classpath = testServer.runtimeClasspath
    shouldRunAfter(tasks.test)
}

tasks.check {
    dependsOn(testServerTest)
}

dependencies {
    implementation(platform(libs.spring.boot.bom))
    implementation(libs.spring.boot.starter.webmvc)
    implementation(libs.spring.boot.starter.security)
    implementation(libs.spring.boot.starter.jdbc)
    implementation(libs.postgresql)
    implementation(libs.bouncycastle)
    implementation(libs.java.otp)
    implementation(libs.jakarta.mail.api)
    implementation(libs.angus.mail)
    implementation(libs.zxing.core)
    implementation(libs.kotlin.reflect)

    testImplementation(libs.spring.boot.test)
    testImplementation(libs.junit.jupiter)
    testImplementation(libs.assertj.core)
    testRuntimeOnly(libs.junit.platform.launcher)
}

springBoot {
    mainClass = serverMain
}

application {
    mainClass = "com.gahyki.theweb.cli.CliKt"
    applicationName = "theweb"
}

val repoRoot: File = rootDir.parentFile

tasks.processResources {
    from(repoRoot.resolve("contract")) {
        include("*.json")
        // Only tests read these: GithubTest's and the page's example answers, the continue value and the app page hrefs both sides check.
        exclude("github.json", "oidc.json", "hrefs.json")
        into("contract")
    }
    from(repoRoot.resolve("db/migrations")) {
        include("*.sql")
        into("db/migrations")
    }
    val migrations = repoRoot.resolve("db/migrations")
    inputs.dir(migrations)
    doLast {
        val names = migrations.listFiles { file -> file.name.endsWith(".sql") }!!.map { it.name }.sorted()
        destinationDir.resolve("db/migrations/index").writeText(names.joinToString("\n", postfix = "\n"))
    }
}

tasks.bootJar {
    archiveFileName = "theweb.jar"
    mainClass = serverMain
}

tasks.named<org.springframework.boot.gradle.tasks.aot.ProcessAot>("processAot") {
    applicationMainClass = serverMain
}

tasks.withType<Test>().configureEach {
    useJUnitPlatform()
    // Whether the Postgres tests can run changes the outcome, so it is an input; the URL itself isn't.
    inputs.property("postgres", providers.environmentVariable("TEST_DATABASE_URL").map { "set" }.orElse("unset"))
    inputs.property("ci", providers.environmentVariable("CI").orElse(providers.environmentVariable("GITHUB_ACTIONS")).map { "set" }.orElse("unset"))
    systemProperty("theweb.repoRoot", repoRoot.absolutePath)
    systemProperty("user.language", "en")
    maxHeapSize = "1g"
    testLogging {
        events("failed", "skipped")
        exceptionFormat = TestExceptionFormat.FULL
        showStandardStreams = false
    }
}

val testJar = tasks.register<Jar>("testJar") {
    archiveClassifier = "tests"
    from(sourceSets.test.get().output)
}

val testServerJar = tasks.register<Jar>("testServerJar") {
    archiveClassifier = "test-server"
    from(testServer.output)
}

tasks.register<Sync>("installTestServer") {
    group = "distribution"
    description = "Copies the Playwright fixture's classpath into build/test-server/lib."
    from(tasks.jar, testJar, testServerJar)
    from(configurations[testServer.runtimeClasspathConfigurationName])
    into(layout.buildDirectory.dir("test-server/lib"))
}

graalvmNative {
    toolchainDetection = false
    binaries {
        named("main") {
            imageName = "theweb"
            mainClass = serverMain
            // Fits the 8 GB build machine: the builder's heap plus the native linker.
            buildArgs.addAll("-J-Xmx5g", "-march=compatibility")
            // Mostly static, so distroless base has every library it needs; needs a static zlib.
            if (providers.gradleProperty("theweb.nativeDynamic").orNull != "true") {
                buildArgs.add("--static-nolibc")
            }
        }
    }
}
