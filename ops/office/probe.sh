command -v soffice >/dev/null 2>&1 || { echo 'YODA_PROBE the image has no soffice (LibreOffice)'; exit 3; }
command -v pandoc >/dev/null 2>&1 || { echo 'YODA_PROBE the image has no pandoc'; exit 3; }
printf '# Yoda\n\nภาษาไทย: ทดสอบการแปลงเอกสาร yoda-probe-ok\n' >probe.md
pandoc probe.md -o probe.docx 2>/tmp/yoda-probe.err || { echo "YODA_PROBE pandoc could not turn markdown into docx: $(tail -n 2 /tmp/yoda-probe.err | tr '\n' ' ')"; exit 4; }
head -c 2 probe.docx | grep -q PK || { echo 'YODA_PROBE pandoc wrote no docx'; exit 4; }
soffice --headless --norestore --convert-to pdf --outdir . probe.docx >/tmp/yoda-probe.err 2>&1 || { echo "YODA_PROBE soffice could not turn docx into pdf: $(tail -n 2 /tmp/yoda-probe.err | tr '\n' ' ')"; exit 4; }
head -c 5 probe.pdf 2>/dev/null | grep -q '%PDF' || { echo "YODA_PROBE soffice wrote no pdf: $(tail -n 2 /tmp/yoda-probe.err | tr '\n' ' ')"; exit 4; }
fonts=$(grep -aoE '/FontName */[A-Z]{6}[+][A-Za-z0-9_-]+' probe.pdf | sed 's/.*+//' | sort -u | tr '\n' ' ')
thai=''
for f in $(fc-list :lang=th family 2>/dev/null | cut -d, -f1 | tr -d ' ' | sort -u); do case " $fonts" in *" $f"*) thai=$f; break ;; esac; done
[ -n "$thai" ] || { echo "YODA_PROBE the pdf has no Thai font (it has: $fonts): the image needs Thai fonts (Debian: fonts-thai-tlwg)"; exit 5; }
printf '%s, %s, Thai font %s\n' "$(soffice --version 2>/dev/null | head -n 1 | cut -d' ' -f1-2)" "$(pandoc --version | head -n 1)" "$thai" >probe.html
