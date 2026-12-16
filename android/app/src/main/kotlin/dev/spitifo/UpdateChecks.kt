package dev.spitifo

import java.security.MessageDigest
import java.net.URI

/**
 * What decides whether a downloaded APK may be handed to the system installer.
 * Pure Kotlin on purpose (no Android classes), so the whole policy runs in JVM
 * unit tests: [UpdateInstaller] only gathers the facts and calls in here.
 *
 * Nothing is installed unless every check passes, and each failure maps to one
 * of the `error` values the page understands (`spitifo:update`, see
 * frontend/src/update/bridge.js).
 */
object UpdateChecks {

    /** The `error` field of the `spitifo:update` event. */
    enum class Failure(val code: String) {
        NETWORK("network"),
        CHECKSUM("checksum"),
        SIGNATURE("signature"),
        CANCELLED("cancelled"),
        OTHER("other"),
    }

    /** What the system says an APK file (or the installed app) is. */
    class ApkIdentity(
        val packageName: String,
        val versionCode: Long,
        val versionName: String?,
        /** DER certificates of every signer. */
        val signers: List<ByteArray>,
    )

    /** SHA-1 of the release certificate: also what Google sign-in is tied to (docs/release.md). */
    const val RELEASE_SHA1 = "F5:2E:7E:03:40:6A:4C:AE:D6:35:09:68:E1:AF:EF:E6:BE:9F:75:1F"

    const val EXPECTED_PACKAGE = "dev.spitifo"

    /** The one place an update may come from. */
    private const val RELEASE_HOST = "github.com"
    private const val RELEASE_PATH = "/asormar/spitifo/releases/download/"

    /**
     * GitHub serves the asset itself from a second host after a redirect. The
     * same two as Windows (ALLOWED_NETLOCS in backend/app/update_install.py).
     */
    private val CDN_HOSTS = setOf(
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    )

    /** An APK is ~100 MB; anything far past that is not ours. */
    const val MAX_BYTES = 400L * 1024 * 1024

    private val HEX64 = Regex("^[0-9a-fA-F]{64}$")
    private val SEMVER = Regex("^(\\d{1,4})\\.(\\d{1,2})\\.(\\d{1,2})$")

    /**
     * The URL the page may ask to download: https, github.com, exactly the
     * repository's release downloads. Anything else (another repository, a
     * lookalike host, `..` tricks, userinfo, a port) is refused.
     */
    fun isReleaseUrl(url: String): Boolean {
        val uri = try { URI(url) } catch (e: Exception) { return false }
        if (uri.scheme != "https" || uri.userInfo != null || uri.port != -1) return false
        if (uri.host != RELEASE_HOST) return false
        if (uri.query != null || uri.fragment != null) return false
        val path = uri.path ?: return false
        // rawPath so an encoded `..` cannot slip through the prefix check.
        val raw = uri.rawPath ?: return false
        if (!path.startsWith(RELEASE_PATH) || path.length == RELEASE_PATH.length) return false
        if ("%" in raw || ".." in path || "//" in path) return false
        return path.endsWith(".apk")
    }

    /**
     * A hop of the redirect chain: still https, and either the release URL or
     * one of GitHub's two asset hosts ([CDN_HOSTS]).
     */
    fun isAllowedRedirect(url: String): Boolean {
        if (isReleaseUrl(url)) return true
        val uri = try { URI(url) } catch (e: Exception) { return false }
        val host = uri.host?.lowercase() ?: return false
        return uri.scheme == "https" && uri.userInfo == null && uri.port == -1 && host in CDN_HOSTS
    }

    /** Lower-case 64-hex digest, or null when [value] is not a SHA-256. */
    fun normalizeSha256(value: String?): String? =
        value?.trim()?.takeIf { HEX64.matches(it) }?.lowercase()

    fun sha256Hex(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))

    /** `X.Y.Z` as `major*10000 + minor*100 + patch` (docs/release.md), or null. */
    fun versionCodeOf(version: String): Long? {
        val m = SEMVER.matchEntire(version.trim()) ?: return null
        val (major, minor, patch) = m.destructured
        return major.toLong() * 10000 + minor.toLong() * 100 + patch.toLong()
    }

    /** SHA-1 of a DER certificate as `AA:BB:...`, the form keytool and docs/release.md use. */
    fun sha1Fingerprint(cert: ByteArray): String =
        hex(MessageDigest.getInstance("SHA-1").digest(cert)).uppercase()
            .chunked(2).joinToString(":")

    /**
     * Everything a downloaded APK has to be before the installer sees it, or the
     * reason it is not. [pinned] is the release certificate's SHA-1; debug builds
     * (signed with the debug key, which is also what their APKs are signed with)
     * pass null and rely on "same signer as the installed app" only.
     */
    fun verify(
        apk: ApkIdentity,
        installed: ApkIdentity,
        version: String,
        pinned: String? = RELEASE_SHA1,
    ): Failure? {
        val expectedCode = versionCodeOf(version) ?: return Failure.OTHER
        if (apk.packageName != EXPECTED_PACKAGE || apk.packageName != installed.packageName) {
            return Failure.OTHER
        }
        if (apk.signers.size != 1 || installed.signers.size != 1) return Failure.SIGNATURE
        val apkCert = apk.signers.single()
        if (!apkCert.contentEquals(installed.signers.single())) return Failure.SIGNATURE
        if (pinned != null && !sha1Fingerprint(apkCert).equals(pinned, ignoreCase = true)) {
            return Failure.SIGNATURE
        }
        // Strictly newer than what runs now, and the one the page announced.
        if (apk.versionCode <= installed.versionCode) return Failure.OTHER
        if (apk.versionCode != expectedCode || apk.versionName != version.trim()) return Failure.OTHER
        return null
    }

    private fun hex(bytes: ByteArray): String =
        bytes.joinToString("") { "%02x".format(it.toInt() and 0xff) }
}
