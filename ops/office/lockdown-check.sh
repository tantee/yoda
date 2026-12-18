# Security review of PR #198, L1: checks in the office image that its lockdown layer (yoda-lockdown.xcd) holds against
# the per-run profile. The profile asks for macros at the lowest security level and for link updates; LibreOffice
# must drop those values (they are finalized) when it converts a document. Run in a writable folder, HOME on a tmpfs.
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
echo 'lockdown-check: macros and link updates are locked'
