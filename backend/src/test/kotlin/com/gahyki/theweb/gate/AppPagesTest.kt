package com.gahyki.theweb.gate

import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.contract.AppPage
import com.gahyki.theweb.contract.MenuItem
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.json.JsonWriter
import com.gahyki.theweb.json.StrictJson
import com.gahyki.theweb.support.Repo
import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import java.nio.file.Files

/** The TypeScript backend's app page tests, over contract/app.json. */
class AppPagesTest {
    private val contract = AppContract.current

    private fun with(pages: List<AppPage>) = AppContract(contract.gateCsp, contract.siteCsp, contract.appDir, contract.landingPath, pages)

    @Test
    fun `every account role is ranked, member then premium then owner, and each opens its own rank and below`() {
        val opened = Role.entries.associate { role -> role.wire to Role.entries.filter { role.rankAtLeast(it) }.map { it.wire } }
        assertThat(opened).containsExactlyEntriesOf(
            linkedMapOf("member" to listOf("member"), "premium" to listOf("member", "premium"), "owner" to listOf("member", "premium", "owner")),
        )
    }

    @Test
    fun `the menu is each role's pages, in the list's order, each as its card`() {
        val pages = listOf(
            AppPage("/a", "A", "Line A.", Role.OWNER),
            AppPage("https://b.gahyki.com/start", "B", "Line B.", Role.MEMBER),
            AppPage("/c", "C", "Line C.", Role.PREMIUM),
        )
        val (a, b, c) = pages.map { MenuItem(it.href, it.label, it.description) }
        assertThat(with(pages).menuFor(Role.MEMBER)).containsExactly(b)
        assertThat(with(pages).menuFor(Role.PREMIUM)).containsExactly(b, c)
        assertThat(with(pages).menuFor(Role.OWNER)).containsExactly(a, b, c)
        assertThat(with(emptyList()).menuFor(Role.OWNER)).isEmpty()
    }

    @Test
    fun `today the Archive is the one page, for premium accounts and the owner, at its sign-in on its own host`() {
        val archive = AppPage("https://archive.gahyki.com/api/auth/sign-in", "Archive", "A small drive for your files.", Role.PREMIUM)
        assertThat(contract.pages).containsExactly(archive)
        assertThat(contract.menuFor(Role.MEMBER)).isEmpty()
        assertThat(contract.menuFor(Role.PREMIUM)).containsExactly(MenuItem(archive.href, archive.label, archive.description))
        assertThat(contract.menuFor(Role.OWNER)).isEqualTo(contract.menuFor(Role.PREMIUM))
    }

    @Test
    fun `a page is a path on the app host or another app's https address on its own gahyki-com host`() {
        for (href in listOf(
            "/notes",
            "/a1-b",
            "https://archive.gahyki.com/api/auth/sign-in",
            "https://archive.gahyki.com",
            "https://archive.gahyki.com/",
            "https://apps.gahyki.com/x",
            "https://www2.gahyki.com/a.b_c~d-e",
        )) {
            assertThat(AppPage(href, "A", "Line.", Role.MEMBER).href).isEqualTo(href)
        }
    }

    @Test
    fun `contract-app-json refuses any other href, so the app doesn't start with one`() {
        for (href in listOf(
            "",
            "/",
            "notes",
            "/Notes",
            "/notes/x",
            "//archive.gahyki.com/x",
            "http://archive.gahyki.com/x",
            "HTTPS://archive.gahyki.com/x",
            "https://Archive.gahyki.com/x",
            "ftp://archive.gahyki.com/x",
            "javascript:alert(1)",
            "https://app.gahyki.com/x",
            "https://app.gahyki.com",
            "https://www.gahyki.com/",
            "https://gahyki.com/x",
            "https://a.b.gahyki.com/x",
            "https://-a.gahyki.com/x",
            "https://a-.gahyki.com/x",
            "https://archive.gahyki.com./x",
            "https://archive.gahyki.com.example.com/x",
            "https://archivegahyki.com/x",
            "https://archive.example.com/x",
            "https://user@archive.gahyki.com/x",
            "https://user:pass@archive.gahyki.com/x",
            "https://archive.gahyki.com@example.com/x",
            "https://archive.gahyki.com:443/x",
            "https://archive.gahyki.com:8443/x",
            "https://archive.gahyki.com/x?next=/y",
            "https://archive.gahyki.com/x?",
            "https://archive.gahyki.com/x#top",
            "https://archive.gahyki.com/x#",
            "https://archive.gahyki.com/a b",
            "https://archive.gahyki.com/a%2Fb",
            "https://archive.gahyki.com\\x",
            "https://archive.gahyki.com/x\n",
            " https://archive.gahyki.com/x",
        )) {
            assertThatThrownBy { AppPage(href, "A", "Line.", Role.MEMBER) }.`as`(href).isInstanceOf(IllegalArgumentException::class.java)
            val json = """{"gateCsp":"x","siteCsp":"x","buildDirs":{"appDir":"dist"},"landingPath":"/","appPages":[""" +
                """{"href":${JsonWriter.write(href)},"label":"A","description":"Line.","minimumRole":"member"}]}"""
            assertThatThrownBy { AppContract.parse(StrictJson.parse(json)) }.`as`(href).hasMessageContaining("contract/app.json")
        }
    }

    @Test
    fun `no page sits at the landing, sign-in, the site's paths or the API, and none is listed twice`() {
        val router = Files.readString(Repo.root.resolve("src/router.ts"))
        val viewPaths = router.substringAfter("const VIEW_PATHS").substringBefore("};")
        val routePaths = router.substringAfter("const ROUTE_PATHS").substringBefore(";")
        val path = Regex(":\\s*\"(/[^\"]*)\"")
        val taken = (path.findAll(viewPaths) + path.findAll(routePaths)).map { it.groupValues[1] }.toSet() + setOf("/home")
        assertThat(taken).contains("/", "/system", "/contact", "/sign-in")
        for (page in contract.pages) {
            assertThat(page.href !in taken && page.href != "/api").`as`(page.href).isTrue()
            assertThat(contract.pages.count { it.href == page.href }).isEqualTo(1)
        }
    }

    @Test
    fun `every page's card has a title of at most 16 characters and a line of at most 32, on one line`() {
        for (page in contract.pages) {
            for (text in listOf(page.label, page.description)) {
                assertThat(Regex("\\S(?:.*\\S)?").matches(text)).`as`(text).isTrue()
            }
            assertThat(page.label.length <= 16 && page.description.length <= 32).`as`(page.href).isTrue()
        }
    }
}
