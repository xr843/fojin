"""Health-state classification for external data sources.

外部数据源的健康状态分类逻辑。

`health_status` (column on ``data_sources``) is the cron-updated reachability
signal, independent of ``is_active`` (which is editorial removal). This module
holds the pure classification logic so it can be unit-tested without network
or DB; the probing/IO lives in ``scripts/health_check_sources.py``.

Valid statuses: ok | degraded | cert_invalid | unreachable | moved
"""

import html
import ipaddress
import re
import socket
from collections.abc import Mapping, Sequence
from datetime import datetime
from urllib.parse import urlsplit

# Probe error kinds the caller may report. Anything that is not a clean HTTP
# response with a status code falls into one of these.
SSL_ERROR = "ssl"
# A cert chain that is merely *incomplete* — the server omitted an intermediate
# certificate ("unable to get local issuer certificate"). AIA-fetching browsers
# (Chrome/Edge/Safari, the large majority of readers) complete the chain and
# load the page normally, so this is not worth a "证书异常" badge. The probe
# assigns this token only after confirming both that the host serves content and
# that the leaf advertises an AIA caIssuers URL — so a genuinely untrusted root,
# which raises the same OpenSSL error, is not downgraded. See
# scripts/health_check_sources.py.
SSL_CHAIN_INCOMPLETE = "ssl_chain_incomplete"

VALID_STATUSES = frozenset({"ok", "degraded", "cert_invalid", "unreachable", "moved"})


def is_incomplete_chain_error(message: str | None) -> bool:
    """True for the *missing-intermediate* TLS family — OpenSSL's "unable to get
    local issuer certificate" (verify code 20).

    This is a coarse pre-filter, not a final verdict. Code 20 covers two cases:
    a server that merely omitted an intermediate (AIA-capable browsers refetch
    it and load the page) and, less commonly, a leaf signed by a CA absent from
    every trust store with no AIA pointer (browsers reject it). The caller only
    downgrades to ``ok`` after a second check confirms the leaf actually
    advertises an AIA caIssuers URL — see ``_chain_gap_is_browser_recoverable``
    in scripts/health_check_sources.py — so this function deliberately stays
    broad. Hard failures with a different signature (expired, hostname mismatch,
    self-signed leaf, weak key, old-TLS alert) never match here and stay
    ``cert_invalid``.
    """
    if not message:
        return False
    return "unable to get local issuer certificate" in message.lower()


def _ip_is_blocked(ip: str) -> bool:
    """True for any non-public address: private, loopback, link-local, etc.

    Unparseable input is treated as blocked (fail closed)."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return True
    return (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
        # 100.64.0.0/10（运营商级 NAT / 云元数据 / 组网内网）既非 private 也非
        # global，只有这一项拦得住；与 core/url_security.py 保持一致。
        or not addr.is_global
    )


HOST_PUBLIC = "public"
HOST_DNS_UNRESOLVED = "dns_unresolved"
HOST_NON_PUBLIC = "non_public"


def classify_host(host: str | None) -> str:
    """Why (or whether) ``host`` may be probed: public / dns_unresolved / non_public.

    These two failure modes were previously collapsed into one verdict
    ("unresolvable or non-public host"), which is wrong in both directions:

    - **dns_unresolved** usually says more about the *prober* than the site. The
      cron runs from a single VPS; several curated academic domains that resolve
      fine elsewhere fail ``getaddrinfo`` there. Reporting those as a fault of
      the source puts a wrong badge on a live institution.
    - **non_public** is a fact the prober can establish on its own — the name
      resolves to RFC1918 / loopback / metadata space — and is exactly the SSRF
      target the guard exists to refuse.

    Only the latter deserves editorial confidence; see :func:`probe_confidence`.
    A host with no name to look up is ``non_public`` (fail closed), keeping the
    SSRF guard's original semantics.
    """
    if not host:
        return HOST_NON_PUBLIC
    try:
        infos = socket.getaddrinfo(host, None)
    except (socket.gaierror, UnicodeError, OSError):
        return HOST_DNS_UNRESOLVED
    if not infos:
        return HOST_DNS_UNRESOLVED
    if any(_ip_is_blocked(info[4][0]) for info in infos):
        return HOST_NON_PUBLIC
    return HOST_PUBLIC


def host_is_public(host: str | None) -> bool:
    """True only when *every* address ``host`` resolves to is publicly routable.

    The health-check cron follows redirects from admin-editable source URLs on a
    VPS with internal network reach; without this guard a hijacked source could
    redirect the probe at ``169.254.169.254`` (cloud metadata) or an RFC1918
    host — an SSRF. A residual DNS-rebinding window remains between this check
    and httpx's own connect-time resolution; acceptable for a cron over curated
    academic sites, but noted deliberately.

    Stays a strict allow-list over :func:`classify_host`: anything that is not
    provably public — including a name that would not resolve — is refused."""
    return classify_host(host) == HOST_PUBLIC


CERT_EXPIRED = "expired"
CERT_HOSTNAME_MISMATCH = "hostname_mismatch"
CERT_LOOKS_VALID = "looks_valid"
CERT_UNKNOWN = "unknown"


def _san_matches(host: str, pattern: str) -> bool:
    """RFC 6125 hostname matching for a single dNSName entry.

    A wildcard is only valid in the left-most label and only spans one label:
    ``*.cnki.net`` matches ``www.cnki.net`` but neither ``cnki.net`` itself nor
    ``a.b.cnki.net``."""
    host = host.lower().rstrip(".")
    pattern = pattern.lower().rstrip(".")
    if not pattern:
        return False
    if not pattern.startswith("*."):
        return host == pattern
    suffix = pattern[1:]  # ".cnki.net"
    if not host.endswith(suffix):
        return False
    leftmost = host[: -len(suffix)]
    return bool(leftmost) and "." not in leftmost


def classify_cert(
    *,
    host: str,
    not_after: datetime | None,
    san_dns: Sequence[str],
    now: datetime,
) -> str:
    """Re-derive a cert verdict from the leaf itself, independent of the handshake.

    A TLS handshake failure is not by itself evidence that the *site* is broken.
    Two production examples: ``www.cnki.net`` was recorded as "Hostname
    mismatch" though its leaf carries ``*.cnki.net`` (which covers it) and runs
    to 2027; a Sinica site was recorded as "has expired" with a leaf valid for
    another month. In both, what the prober saw differs from what the rest of
    the world sees — interception, a stale trust store, a geo-routed edge — and
    the source is fine.

    Expiry is checked before hostname because it is the harder fact *about the
    leaf in hand* — but it is **not** vantage-independent, as this docstring
    once claimed. Which leaf you are handed depends on where you dial from (see
    the CDN-default-cert cases in :func:`probe_confidence`), so this verdict
    describes one edge, never the source — which is why no cert verdict is
    allowed to reach ``high`` confidence.

    ``CERT_UNKNOWN`` means the leaf could not be read at all (e.g. the server
    aborts the handshake before sending one), so nothing was re-verified and
    nothing may be claimed.
    """
    if not_after is None:
        return CERT_UNKNOWN
    if not_after <= now:
        return CERT_EXPIRED
    if not san_dns:
        return CERT_UNKNOWN
    if any(_san_matches(host, pattern) for pattern in san_dns):
        return CERT_LOOKS_VALID
    return CERT_HOSTNAME_MISMATCH


CONFIDENCE_HIGH = "high"
CONFIDENCE_LOW = "low"


def probe_confidence(*, status: str, error: str | None, cert: str | None) -> str:
    """How much a verdict may be trusted outside the prober's own vantage.

    Only ``high`` verdicts are safe to show a reader as a fault of the *source*;
    ``low`` ones are recorded for operators but say as much about the probe
    environment as about the site.

    high — the server answered with an HTTP status (the origin spoke, and a code
    it chose to return is the same everywhere), or the host resolves into
    non-public space (a fact the prober establishes from DNS alone).

    low — everything the prober cannot separate from its own vantage: timeouts,
    dropped connections, DNS failures (all routinely caused by a datacenter IP
    being blocked or by the VPS's resolver), **and every TLS rejection**.

    On certs this deliberately reverses 0172, which promoted a cert fault to
    ``high`` once a re-read of the leaf corroborated it. The re-read dials the
    same host from the same machine, so it can only confirm what *this* vantage
    is served — never that the fault exists anywhere else. A 2026-08-15 audit
    found the gap is not theoretical; from the Singapore VPS, with SNI sent and
    a valid chain:

        www.cnki.net      -> CN = *.cdn.myqcloud.com   (Tencent CDN default)
        www.palitext.com  -> CN = *.stackcp.com        (host's default)
        cbc.dila.edu.tw   -> CN = dazangthings.nz

    while a second vantage is served each site's own, in-date certificate. Both
    cert families are affected — youfun.litphil.sinica.edu.tw was recorded
    "expired" against a leaf valid to 2026-10-28 elsewhere — so neither
    CERT_EXPIRED nor CERT_HOSTNAME_MISMATCH survives as evidence about the
    *source*. A CDN edge answering for a name it holds no certificate for is a
    fact about that edge; badging it tells a reader in another region that a
    live institution is broken.

    ``cert`` is therefore no longer consulted here. It is still recorded in
    ``health_detail`` — an operator wants to know which cert fault was seen —
    and stays in the signature so callers and the detail line are unchanged.
    """
    if error is None:
        return CONFIDENCE_HIGH
    if error == HOST_NON_PUBLIC:
        return CONFIDENCE_HIGH
    return CONFIDENCE_LOW


def _registrable_host(url: str | None) -> str:
    """Return a normalised host for same-site comparison.

    Lower-cased, leading ``www.`` stripped. Returns ``""`` when the URL has no
    host (so two host-less URLs never compare equal to a real host)."""
    if not url:
        return ""
    host = (urlsplit(url).hostname or "").lower()
    return host[4:] if host.startswith("www.") else host


def _same_site(host_a: str, host_b: str) -> bool:
    """True when two hosts belong to the same site.

    Equal hosts, or one a dotted sub-domain of the other — ``read.84000.co``
    and ``84000.co``, ``collections.vam.ac.uk`` and ``vam.ac.uk``. A redirect
    between these is a sub-domain restructure by the same operator, not a move.
    (Sibling sub-domains under a shared parent are *not* caught — telling those
    apart needs a public-suffix list; treating them as moved is the safe miss.)
    """
    if not host_a or not host_b:
        return False
    return (
        host_a == host_b
        or host_a.endswith("." + host_b)
        or host_b.endswith("." + host_a)
    )


def _is_moved(requested_url: str, final_url: str | None) -> bool:
    """True when a redirect landed on a different site.

    Path-only redirects, http→https upgrades, www-prefix changes and
    sub-domain restructures within the same site are *not* moves — sites
    reorganise constantly and those are not actionable."""
    if not final_url:
        return False
    src = _registrable_host(requested_url)
    dst = _registrable_host(final_url)
    if not src or not dst:
        return False
    return not _same_site(src, dst)


# A lapsed domain gets re-registered by gambling, adult or domain-sale sites. Matched against
# host + <title> only: body text of ordinary library pages trips these words constantly.
_TAKEOVER_RE = re.compile(
    r"casino|\bslots?\b|\bbetting\b|sportsbook|\bpoker\b|baccarat|gacor|\btogel\b|\bjudi\b"
    r"|\bporn|\bescorts?\b|คาสิโน|บาคาร่า|สล็อต|แทงบอล|เว็บพนัน|카지노|オンラインカジノ"
    r"|赌场|賭場|赌博|賭博|博彩|娱乐城|娛樂城|百家乐|百家樂|老虎机|老虎機|成人视频|成人影片|cá cược|nhà cái"
    r"|domain (?:name )?(?:is |may be )?for sale|\.[a-z]{2,6} is for sale|buy this domain|hugedomains"
    r"|域名(?:出售|转让)|網域(?:出售|轉讓)",
    re.IGNORECASE,
)
_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)


def page_title(body: str | None) -> str:
    """The page's <title>, unescaped and collapsed to one line ("" when absent)."""
    match = _TITLE_RE.search((body or "")[:200_000])
    return " ".join(html.unescape(match.group(1)).split()) if match else ""


def looks_taken_over(url: str | None, title: str) -> bool:
    """True when the page a source URL ends on is a gambling / adult / for-sale site.

    Editorial alert only — it never changes ``health_status`` or hides a source by itself."""
    return bool(_TAKEOVER_RE.search(f"{_registrable_host(url)} {title}"))


def is_new_destination(status: str, detail: str | None, prev_status: str | None, prev_detail: str | None) -> bool:
    """True when a source started redirecting off-site since the last probe, or now lands on a
    different site than it did then — the moment somebody should look at it once."""
    if status != "moved":
        return False
    if prev_status != "moved":
        return True
    return not _same_site(_registrable_host(detail), _registrable_host(prev_detail))


def _header_value(headers: Mapping[str, str] | None, name: str) -> str:
    if not headers:
        return ""
    wanted = name.lower()
    for key, value in headers.items():
        if key.lower() == wanted:
            return value.strip().lower()
    return ""


def _is_challenge_response(
    status_code: int | None,
    response_headers: Mapping[str, str] | None,
    response_text: str | None,
) -> bool:
    """True when a reachable site returned an anti-bot challenge page."""
    if status_code is None:
        return False
    if _header_value(response_headers, "cf-mitigated") == "challenge":
        return True

    if status_code not in (403, 429, 503):
        return False
    body = (response_text or "").lower()
    if not body:
        return False
    if "/cdn-cgi/challenge-platform" in body or "cf-browser-verification" in body:
        return True
    return "just a moment" in body and "cloudflare" in body


def classify_health(
    *,
    error: str | None,
    status_code: int | None,
    requested_url: str,
    final_url: str | None,
    response_headers: Mapping[str, str] | None = None,
    response_text: str | None = None,
) -> str:
    """Map a single probe outcome to a ``health_status`` value.

    Args:
        error: ``None`` for a clean HTTP response; otherwise the probe error
            kind — ``"ssl"`` for a certificate failure, or any other token
            (``"timeout"``, ``"connect"``, ``"redirect_loop"``, ``"other"``)
            for an unreachable host.
        status_code: final HTTP status, or ``None`` when ``error`` is set.
        requested_url: the URL the probe started from.
        final_url: the URL after following redirects, or ``None``.
        response_headers: final response headers, when a response exists.
        response_text: bounded final response text, used only to recognise
            anti-bot challenge pages that do not expose a dedicated header.

    Returns:
        One of :data:`VALID_STATUSES`.
    """
    if error == SSL_ERROR:
        return "cert_invalid"
    if error == SSL_CHAIN_INCOMPLETE:
        # Only a missing-intermediate chain gap, and the probe already confirmed
        # the host serves content — browsers load it, so no badge.
        return "ok"
    if error is not None:
        return "unreachable"

    # A cross-domain redirect is the most actionable editorial signal — surface
    # it even if the new domain itself answered with an error status.
    if _is_moved(requested_url, final_url):
        return "moved"

    if status_code is None:
        return "unreachable"
    if _is_challenge_response(status_code, response_headers, response_text):
        return "ok"
    if status_code >= 500:
        return "unreachable"
    # Only 404/410 mean the page is genuinely gone — that is a degraded source.
    # Every other 4xx (400 bad-request, 401 auth-required, 403 bot/geo-blocked,
    # 429 rate-limited) means the server answered and the site is up; it just
    # won't serve an automated probe. Treating those as degraded wrongly badges
    # healthy major sources (hathitrust, loc.gov, Cloudflare-fronted sites, …),
    # so they classify as ok — the link still works for a human in a browser.
    if status_code in (404, 410):
        return "degraded"
    return "ok"


def resolve_unreachable_since(
    status: str,
    previous: datetime | None,
    now: datetime,
) -> datetime | None:
    """The ``unreachable_since`` value to persist after a probe.

    ``unreachable_since`` marks when a source *first* entered its current
    continuous unreachable streak. It lets the daily digest flag sources down
    long enough to consider deactivating, without storing per-probe history.
    Any non-``unreachable`` verdict ends the streak — including ``degraded``,
    ``cert_invalid`` and ``moved``, since "30 consecutive days *unreachable*"
    is specifically about connectivity, not any unhealthy state.

      - newly unreachable (``previous`` is None)  -> ``now`` (streak starts)
      - still unreachable (``previous`` is set)   -> ``previous`` (streak kept)
      - any other status                          -> ``None`` (streak cleared)

    The probing/IO caller (``scripts/health_check_sources.py``) is a cron
    singleton and the sole writer of this column, so the read-then-write it
    does around this function carries no concurrency hazard. A source that is
    *skipped* (no probe verdict) is never written, so its streak — like its
    other health columns — freezes at the last probed value.
    """
    if status != "unreachable":
        return None
    return now if previous is None else previous
