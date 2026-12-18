# The default sandbox image of the runner's `office` tool tag (apps/runner/src/tool-sandbox.ts, 1.99.3): LibreOffice
# headless (Writer, Calc, Impress, Draw: no GUI) and pandoc, with Thai fonts, so an agent task can make and convert
# Word, Excel, PowerPoint and PDF files with `yoda-check run soffice …` / `yoda-check run pandoc …`.
#
# Built for linux/amd64 and linux/arm64 by every release (release.yml), pushed to ghcr.io/<owner>/yoda/office; the
# runner built by that release names it by digest (its default `toolImages.office`). The packages are not pinned:
# each release installs Debian's current ones, security updates included, and office-updates.yml checks the published
# image every week for Debian security updates it lacks.
FROM debian:12.15-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# Thai: fonts-thai-tlwg (Laksaman, metric-compatible with TH Sarabun PSK; Garuda, Kinnari, Loma, Norasi, …) and
# fonts-noto-core (Noto Sans and Serif Thai); Latin: Liberation (Arial, Times New Roman, Courier New metrics),
# Carlito and Caladea (Calibri, Cambria metrics), DejaVu.
RUN set -eux; \
    apt-get update; \
    # The base image's own packages too (libc, PAM, …): Debian's security updates since it was published.
    DEBIAN_FRONTEND=noninteractive apt-get dist-upgrade -y; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui libreoffice-draw-nogui \
      pandoc \
      fontconfig fonts-thai-tlwg fonts-noto-core fonts-liberation2 fonts-crosextra-carlito fonts-crosextra-caladea \
      fonts-dejavu-core; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/apt /var/log/dpkg.log

# The Thai fonts Office documents name (not free) mapped to their free look-alikes.
COPY fonts.conf /etc/fonts/local.conf
# The sandbox runs as the runner's user with HOME in an empty tmpfs: soffice gets its profile there.
COPY soffice /usr/local/bin/soffice
# No document macros, no link updates, finalized so the per-run profile cannot turn them back on.
COPY yoda-lockdown.xcd /usr/lib/libreoffice/share/registry/yoda-lockdown.xcd
RUN set -eux; \
    chmod 0755 /usr/local/bin/soffice; \
    chmod 0644 /usr/lib/libreoffice/share/registry/yoda-lockdown.xcd; \
    # Nothing in the sandbox needs to change user: no setuid or setgid programs (su, mount, passwd, …).
    find / -xdev -perm /6000 -type f -exec chmod a-s {} +; \
    ln -sf soffice /usr/local/bin/libreoffice; \
    fc-cache -f; \
    soffice --version; pandoc --version | head -n 1; \
    fc-match -f '%{family[0]}\n' 'TH Sarabun New:lang=th'

ENV LANG=C.UTF-8
# Not root by default (the runner passes its own --user; someone running the image by hand gets nobody).
USER 65534:65534
LABEL org.opencontainers.image.description="Yoda runner office sandbox: LibreOffice headless, pandoc, Thai fonts"
CMD ["sh"]
