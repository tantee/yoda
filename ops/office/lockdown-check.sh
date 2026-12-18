# Security review of PR #198, L1: checks in the office image that its lockdown layer (yoda-lockdown.xcd) holds against
# the per-run profile. The profile asks for macros at the lowest security level and for link updates; LibreOffice
# must drop those values (they are finalized) when it converts a document. Then (re-review N3) documents that ask for
# their own automatic link updates (LinkUpdateMode 2, a Writer linked section and a Calc external reference to a
# marker file in the folder) must convert with their cached text only: nothing of the folder is pulled in. Run in a
# writable folder, HOME on a tmpfs.
set -eu
p="${HOME:-/tmp/home}/.yoda-libreoffice/user"
mkdir -p "$p"
cat > "$p/registrymodifications.xcu" <<'X'
<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>0</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>false</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>0</value></prop></item>
</oor:items>
X
printf '# lockdown\n' > lockdown.md
pandoc lockdown.md -o lockdown.docx
soffice --headless --norestore --convert-to pdf --outdir . lockdown.docx > /dev/null 2>&1
head -c 5 lockdown.pdf | grep -q '%PDF' || { echo 'lockdown-check: soffice converted nothing'; exit 4; }
kept=$(grep -oE 'oor:name="(MacroSecurityLevel|DisableMacrosExecution|Link)"' "$p/registrymodifications.xcu" || true)
[ -z "$kept" ] || { echo "lockdown-check: the profile still sets: $kept"; exit 5; }
here=$(pwd)
printf 'YODA-LINK-MARKER\n' > marker.txt
cat > marker.fodt <<'X'
<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.text">
 <office:body><office:text><text:p>YODA-LINK-MARKER</text:p></office:text></office:body>
</office:document>
X
cat > linked.fodt <<X
<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.text">
 <office:settings><config:config-item-set config:name="ooo:configuration-settings"><config:config-item config:name="LinkUpdateMode" config:type="short">2</config:config-item></config:config-item-set></office:settings>
 <office:body><office:text><text:p>before</text:p>
  <text:section text:name="Linked"><text:section-source xlink:href="file://$here/marker.fodt" xlink:type="simple" xlink:show="embed" text:filter-name="OpenDocument Text Flat XML"/><text:p>cached</text:p></text:section>
 </office:text></office:body>
</office:document>
X
cat > linked.fods <<X
<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0" xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.spreadsheet">
 <office:settings><config:config-item-set config:name="ooo:configuration-settings"><config:config-item config:name="LinkUpdateMode" config:type="short">2</config:config-item></config:config-item-set></office:settings>
 <office:body><office:spreadsheet><table:table table:name="Sheet1"><table:table-row>
  <table:table-cell table:formula="of:=['file://$here/marker.txt'#\$marker.A1]" office:value-type="string" office:string-value="cached"><text:p>cached</text:p></table:table-cell>
 </table:table-row></table:table></office:spreadsheet></office:body>
</office:document>
X
soffice --headless --norestore --convert-to txt:Text --outdir . linked.fodt > /dev/null 2>&1
soffice --headless --norestore --convert-to csv --outdir . linked.fods > /dev/null 2>&1
for f in linked.txt linked.csv; do
  grep -q cached "$f" || { echo "lockdown-check: $f was not converted"; exit 4; }
  ! grep -q YODA-LINK-MARKER "$f" || { echo "lockdown-check: $f pulled in the linked file"; exit 6; }
done
echo 'lockdown-check: macros and link updates are locked; linked files are not pulled in'
