package com.gahyki.theweb.gate

import com.gahyki.theweb.contract.AppContract
import com.gahyki.theweb.contract.AppPage
import com.gahyki.theweb.contract.MenuItem
import com.gahyki.theweb.contract.Role
import com.gahyki.theweb.support.Repo
import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import java.nio.file.Files

/** The TypeScript backend's app page tests, over contract/app.json. */
class AppPagesTest {
    private val contract = AppContract.current

    private fun with(pages: List<AppPage>) = AppContract(
        contract.sandboxCsp, contract.siteCsp, contract.appDir, contract.sandboxDir, contract.sandboxAssets,
        contract.landingPath, contract.sandboxPath, pages,
    )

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
            AppPage("/b", "B", "Line B.", Role.MEMBER),
            AppPage("/c", "C", "Line C.", Role.PREMIUM),
        )
        fun card(name: String) = MenuItem("/${name.lowercase()}", name, "Line $name.")
        assertThat(with(pages).menuFor(Role.MEMBER)).containsExactly(card("B"))
        assertThat(with(pages).menuFor(Role.PREMIUM)).containsExactly(card("B"), card("C"))
        assertThat(with(pages).menuFor(Role.OWNER)).containsExactly(card("A"), card("B"), card("C"))
        assertThat(with(emptyList()).menuFor(Role.OWNER)).isEmpty()
    }

    @Test
    fun `a page is found only at its exact path`() {
        assertThat(contract.pageAt("/sandbox")?.label).isEqualTo("Sandbox")
        for (path in listOf("/sandbox/", "/Sandbox", "/sandbox/x", "sandbox", "/")) assertThat(contract.pageAt(path)).`as`(path).isNull()
    }

    @Test
    fun `today the sandbox is the first page, and every page opens for members`() {
        assertThat(contract.pages[0]).isEqualTo(AppPage("/sandbox", "Sandbox", "A starter page for experiments.", Role.MEMBER))
        assertThat(contract.pages.filter { it.minimumRole != Role.MEMBER }).isEmpty()
        assertThat(contract.menuFor(Role.PREMIUM)).isEqualTo(contract.menuFor(Role.MEMBER))
    }

    @Test
    fun `no page sits at the landing, sign-in, the site's paths or the API`() {
        val router = Files.readString(Repo.root.resolve("src/router.ts"))
        val viewPaths = router.substringAfter("const VIEW_PATHS").substringBefore("};")
        val routePaths = router.substringAfter("const ROUTE_PATHS").substringBefore(";")
        val path = Regex(":\\s*\"(/[^\"]*)\"")
        val taken = (path.findAll(viewPaths) + path.findAll(routePaths)).map { it.groupValues[1] }.toSet() + setOf("/home")
        assertThat(taken).contains("/", "/system", "/contact", "/sign-in")
        for (page in contract.pages) {
            assertThat(page.path).matches("/[a-z][a-z0-9-]*")
            assertThat(page.path !in taken && page.path != "/api").`as`(page.path).isTrue()
            assertThat(contract.pages.count { it.path == page.path }).isEqualTo(1)
        }
    }

    @Test
    fun `every page's card has a title of at most 16 characters and a line of at most 32, on one line`() {
        for (page in contract.pages) {
            for (text in listOf(page.label, page.description)) {
                assertThat(Regex("\\S(?:.*\\S)?").matches(text)).`as`(text).isTrue()
            }
            assertThat(page.label.length <= 16 && page.description.length <= 32).`as`(page.path).isTrue()
        }
    }
}
