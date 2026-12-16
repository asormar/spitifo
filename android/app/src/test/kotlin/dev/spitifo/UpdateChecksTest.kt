package dev.spitifo

import dev.spitifo.UpdateChecks.ApkIdentity
import dev.spitifo.UpdateChecks.Failure
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The policy that stands between a downloaded APK and the system installer:
 * where it may come from, what its hash, package, signer and version must be.
 * JVM only (UpdateChecks has no Android code).
 */
class UpdateChecksTest {

    private val goodUrl =
        "https://github.com/asormar/spitifo/releases/download/v0.14.0/spitifo-0.14.0-android.apk"

    // A stand-in for a DER certificate: only its bytes matter here.
    private val cert = "release-certificate".toByteArray()
    private val certSha1 = UpdateChecks.sha1Fingerprint(cert)

    private fun apk(
        pkg: String = "dev.spitifo",
        code: Long = 1400,
        name: String? = "0.14.0",
        signers: List<ByteArray> = listOf(cert),
    ) = ApkIdentity(pkg, code, name, signers)

    private val installed = apk(code = 1300, name = "0.13.0")

    // ------------------------------------------------------------------ URL

    @Test
    fun theReleaseUrlOfThisRepositoryIsAccepted() {
        assertTrue(UpdateChecks.isReleaseUrl(goodUrl))
    }

    @Test
    fun anyOtherSourceIsRefused() {
        val bad = listOf(
            "http://github.com/asormar/spitifo/releases/download/v0.14.0/a.apk",
            "https://github.com/other/spitifo/releases/download/v0.14.0/a.apk",
            "https://github.com/asormar/other/releases/download/v0.14.0/a.apk",
            "https://github.com/asormar/spitifo/releases/latest/a.apk",
            "https://github.com/asormar/spitifo/releases/download/",
            "https://evil.com/asormar/spitifo/releases/download/v0.14.0/a.apk",
            "https://github.com.evil.com/asormar/spitifo/releases/download/v0.14.0/a.apk",
            "https://objects.githubusercontent.com/asormar/spitifo/releases/download/v/a.apk",
            "https://user@github.com/asormar/spitifo/releases/download/v0.14.0/a.apk",
            "https://github.com:8443/asormar/spitifo/releases/download/v0.14.0/a.apk",
            "https://github.com/asormar/spitifo/releases/download/../../../evil/a.apk",
            "https://github.com/asormar/spitifo/releases/download/%2e%2e/evil/a.apk",
            "https://github.com/asormar/spitifo/releases/download/v0.14.0/a.apk?x=1",
            "https://github.com/asormar/spitifo/releases/download/v0.14.0/a.exe",
            "file:///sdcard/a.apk",
            "javascript:alert(1)",
            "",
            "not a url",
        )
        for (url in bad) assertFalse("must refuse: $url", UpdateChecks.isReleaseUrl(url))
    }

    @Test
    fun redirectsMayOnlyGoToGithubsOwnCdn() {
        assertTrue(UpdateChecks.isAllowedRedirect(goodUrl))
        assertTrue(UpdateChecks.isAllowedRedirect(
            "https://objects.githubusercontent.com/github-production-release-asset/1/2?x=y"))
        assertTrue(UpdateChecks.isAllowedRedirect(
            "https://release-assets.githubusercontent.com/github-production-release-asset/1/2?x=y"))
        assertFalse(UpdateChecks.isAllowedRedirect("http://objects.githubusercontent.com/a"))
        assertFalse(UpdateChecks.isAllowedRedirect("https://githubusercontent.com/a"))
        assertFalse(UpdateChecks.isAllowedRedirect("https://evilgithubusercontent.com/a"))
        assertFalse(UpdateChecks.isAllowedRedirect("https://objects.githubusercontent.com.evil.com/a"))
        assertFalse(UpdateChecks.isAllowedRedirect("https://evil.com/a"))
        // Only the two asset hosts Windows accepts: raw and user content hold anyone's files.
        for (host in listOf("raw", "gist", "user-images", "anything")) {
            assertFalse(host, UpdateChecks.isAllowedRedirect("https://$host.githubusercontent.com/a"))
        }
        assertFalse(UpdateChecks.isAllowedRedirect("https://github.com/other/repo/releases/download/v/a.apk"))
    }

    // ----------------------------------------------------------------- hash

    @Test
    fun sha256MustBeSixtyFourHexDigits() {
        val ok = "A".repeat(64)
        assertEquals("a".repeat(64), UpdateChecks.normalizeSha256("  $ok "))
        assertNull(UpdateChecks.normalizeSha256(null))
        assertNull(UpdateChecks.normalizeSha256(""))
        assertNull(UpdateChecks.normalizeSha256("a".repeat(63)))
        assertNull(UpdateChecks.normalizeSha256("a".repeat(65)))
        assertNull(UpdateChecks.normalizeSha256("g".repeat(64)))
    }

    @Test
    fun theDigestOfTheBytesIsTheOneTheReleasePublishes() {
        // The well-known SHA-256 of the empty input and of "abc".
        assertEquals(
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            UpdateChecks.sha256Hex(ByteArray(0)),
        )
        assertEquals(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            UpdateChecks.sha256Hex("abc".toByteArray()),
        )
    }

    // -------------------------------------------------------------- version

    @Test
    fun versionCodeIsMajorMinorPatchAsInTheReleaseGuide() {
        assertEquals(1300L, UpdateChecks.versionCodeOf("0.13.0"))
        assertEquals(1400L, UpdateChecks.versionCodeOf("0.14.0"))
        assertEquals(10203L, UpdateChecks.versionCodeOf("1.2.3"))
        assertNull(UpdateChecks.versionCodeOf("0.14"))
        assertNull(UpdateChecks.versionCodeOf("v0.14.0"))
        assertNull(UpdateChecks.versionCodeOf("0.14.0-beta"))
        assertNull(UpdateChecks.versionCodeOf("0.100.0"))
        assertNull(UpdateChecks.versionCodeOf("0.1.0'); alert(1);//"))
    }

    // ---------------------------------------------------------------- verify

    @Test
    fun aNewerApkOfOurAppWithOurSignaturePasses() {
        assertNull(UpdateChecks.verify(apk(), installed, "0.14.0", certSha1))
    }

    @Test
    fun anotherPackageIsRefused() {
        assertEquals(Failure.OTHER, UpdateChecks.verify(apk(pkg = "com.evil"), installed, "0.14.0", certSha1))
    }

    @Test
    fun anotherSignerIsRefusedEvenWithTheRightPackage() {
        val other = apk(signers = listOf("another-key".toByteArray()))
        assertEquals(Failure.SIGNATURE, UpdateChecks.verify(other, installed, "0.14.0", certSha1))
    }

    @Test
    fun noSignerOrSeveralSignersAreRefused() {
        assertEquals(Failure.SIGNATURE, UpdateChecks.verify(apk(signers = emptyList()), installed, "0.14.0", certSha1))
        assertEquals(
            Failure.SIGNATURE,
            UpdateChecks.verify(apk(signers = listOf(cert, cert)), installed, "0.14.0", certSha1),
        )
    }

    @Test
    fun theReleaseBuildAlsoPinsTheReleaseCertificate() {
        // Installed app and APK agree with each other, but not with the pinned key.
        assertEquals(
            Failure.SIGNATURE,
            UpdateChecks.verify(apk(), installed, "0.14.0", UpdateChecks.RELEASE_SHA1),
        )
        // A build that is not a release (debug key on both sides) does not pin.
        assertNull(UpdateChecks.verify(apk(), installed, "0.14.0", pinned = null))
    }

    @Test
    fun theReleaseFingerprintHasTheShapeOfDocsReleaseMd() {
        assertEquals(
            "F5:2E:7E:03:40:6A:4C:AE:D6:35:09:68:E1:AF:EF:E6:BE:9F:75:1F",
            UpdateChecks.RELEASE_SHA1,
        )
        assertTrue(Regex("^([0-9A-F]{2}:){19}[0-9A-F]{2}$").matches(certSha1))
    }

    @Test
    fun theSameOrAnOlderVersionIsRefused() {
        assertEquals(
            Failure.OTHER,
            UpdateChecks.verify(apk(code = 1300, name = "0.13.0"), installed, "0.13.0", certSha1),
        )
        val running = apk(code = 1500, name = "0.15.0")
        assertEquals(Failure.OTHER, UpdateChecks.verify(apk(), running, "0.14.0", certSha1))
    }

    @Test
    fun theApkMustBeTheVersionThePageAnnounced() {
        // The page said 0.14.0; the file is a (newer) 0.15.0, or says another name.
        assertEquals(
            Failure.OTHER,
            UpdateChecks.verify(apk(code = 1500, name = "0.15.0"), installed, "0.14.0", certSha1),
        )
        assertEquals(Failure.OTHER, UpdateChecks.verify(apk(name = "0.14.1"), installed, "0.14.0", certSha1))
        assertEquals(Failure.OTHER, UpdateChecks.verify(apk(), installed, "garbage", certSha1))
    }
}
