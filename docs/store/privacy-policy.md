# Yoda Tester: privacy policy / นโยบายความเป็นส่วนตัว

Public address of this page (the one the Chrome Web Store and Edge Add-ons listings link to):
<https://github.com/tantee/yoda/blob/main/docs/store/privacy-policy.md>

Effective 1 December 2026. [English below](#english).

## ภาษาไทย

**Yoda เทสเตอร์** (Yoda Tester ชื่อเดิม Yoda แจ้งปัญหา / Yoda Reporter) เป็นส่วนขยายของเบราว์เซอร์ที่ใช้คู่กับ **Yoda** ระบบจัดการงานแบบโอเพนซอร์สที่แต่ละ
หน่วยงานติดตั้งและดูแลบนเซิร์ฟเวอร์ของตัวเอง (self-hosted) ผู้พัฒนาส่วนขยายไม่ได้ให้บริการเซิร์ฟเวอร์ใด ๆ และ
ไม่ได้รับข้อมูลของคุณ

### ข้อมูลที่ส่วนขยายจัดการ

เฉพาะเมื่อคุณสั่งเอง:

- ภาพหน้าจอหรือวิดีโอสั้นของแท็บที่คุณเลือก รวมถึงบัฟเฟอร์ย้อนหลัง 30 วินาทีเมื่อคุณเปิดใช้
- console log และคำขอเครือข่ายที่ล้มเหลวของหน้าที่คุณกดเริ่มเก็บ log (ค่า query string ของ URL ถูกตัดออกโดยค่าเริ่มต้น)
- ที่อยู่ ชื่อหน้า ข้อมูลบิลด์ของหน้า เบราว์เซอร์และขนาดหน้าจอ
- ข้อความที่คุณพิมพ์ในรายงาน และโครงการที่เลือก
- ที่อยู่ของ Yoda ที่คุณเชื่อมต่อ ชื่อบัญชีของคุณใน Yoda และโทเคนการเชื่อมต่อ (ไม่ใช่รหัสผ่าน)

ภาพหรือวิดีโออาจมีข้อมูลส่วนบุคคลหรือข้อมูลสุขภาพ หากหน้าที่ทดสอบแสดงข้อมูลเหล่านั้น ส่วนขยายไม่ปิดบังให้อัตโนมัติ
ให้ใช้โมเสก เบลอ หรือปิดทับก่อนส่ง ส่วนที่ปิดแล้วจะถูกฝังลงในภาพก่อนส่ง ภาพต้นฉบับไม่ถูกส่ง

### ข้อมูลไปที่ไหน

- **ไปที่ Yoda ของหน่วยงานคุณเท่านั้น** ที่อยู่ที่คุณใส่ตอนเชื่อมต่อ ผ่าน HTTPS (ยกเว้น localhost สำหรับทดสอบ)
- **ไม่มีบุคคลที่สาม** ไม่มีโฆษณา ไม่มีเครื่องมือวิเคราะห์หรือติดตามการใช้งาน ไม่มีการขายหรือโอนข้อมูล
  ผู้พัฒนาส่วนขยายไม่ได้รับข้อมูลใด ๆ
- Yoda ไม่ส่งภาพ วิดีโอ และ log ให้ AI หากคุณติ๊กว่าข้อความอาจมีข้อมูลผู้ป่วย ชื่อเรื่องและข้อความจะไม่ถูกส่งให้ AI ด้วย

### เก็บไว้ที่ไหน นานเท่าไร

- **ในเบราว์เซอร์:** การตั้งค่า รายชื่อ Yoda กฎจับคู่ URL โทเคน และฉบับร่างของรายงานที่ยังไม่ส่ง (ลบเมื่อส่งแล้ว)
  ลบได้ทั้งหมดโดยถอนการติดตั้งส่วนขยาย หรือกด "ลบ" ที่ Yoda แต่ละรายการในหน้าตั้งค่า
- **ใน Yoda ของหน่วยงาน:** ตามนโยบายของหน่วยงานผู้ดูแล Yoda นั้น ค่าเริ่มต้นเก็บภาพและวิดีโอ 180 วัน และ log 90 วัน
  หลังปิดงาน หน่วยงานของคุณเป็นผู้ควบคุมข้อมูล การขอดู แก้ไข หรือลบข้อมูล ให้ติดต่อผู้ดูแล Yoda ของหน่วยงาน

### สิทธิ์ที่ขอ

ส่วนขยายไม่ขอสิทธิ์เข้าถึงไซต์ใดตอนติดตั้ง จะขอที่อยู่ของ Yoda ตอนเชื่อมต่อ และขอไซต์ทีละไซต์ตอนคุณเริ่มเก็บ log
ที่ไซต์นั้น วิดีโอจะขอสิทธิ์อัดแท็บตอนใช้ครั้งแรก ลบสิทธิ์ได้ในหน้าตั้งค่าของส่วนขยาย

### ติดต่อ

คำถามเกี่ยวกับนโยบายนี้หรือตัวส่วนขยาย: เปิด issue ที่ <https://github.com/tantee/yoda/issues>
คำถามเกี่ยวกับข้อมูลใน Yoda ของหน่วยงาน: ผู้ดูแล Yoda ของหน่วยงานคุณ

การเปลี่ยนแปลงนโยบายนี้จะอยู่ในประวัติของไฟล์นี้ใน GitHub

## English

**Yoda Tester** (formerly Yoda Reporter) is a browser extension for **Yoda**, an open-source work portal that each organisation installs
and runs on its own server (self-hosted). The extension's developer runs no server for it and receives none of your
data.

### What the extension handles

Only when you ask it to:

- A screenshot or short video of the tab you choose, and a 30-second replay buffer when you turn it on.
- The console log and failed network requests of a page where you started log capture (URL query strings are
  removed by default).
- The page's address, title and build information, your browser and screen size.
- The text you type in the report and the project you pick.
- The address of each Yoda you connect, your account name there, and the connection tokens (never your password).

A screenshot or video may contain personal or health data when the page under test shows it. Nothing is masked
automatically: use mosaic, blur or redact before sending. Masked areas are burnt into the image before it is sent;
the original is not sent.

### Where it goes

- **Only to your organisation's Yoda**, at the address you entered when connecting, over HTTPS (localhost allowed
  for testing).
- **No third parties.** No ads, no analytics, no tracking, no sale or transfer of data. The extension's developer
  receives nothing.
- Yoda never sends screenshots, video or logs to AI. If you tick that the text may contain patient data, the title
  and text are kept from AI too.

### Where it is kept, and for how long

- **In your browser:** settings, connected Yodas, URL rules, tokens, and drafts of reports not sent yet (deleted
  once sent). Remove all of it by uninstalling the extension, or remove one Yoda on the settings page.
- **In your organisation's Yoda:** as that organisation decides. By default screenshots and video are kept 180 days
  and logs 90 days after the work item closes. Your organisation is the data controller: ask its Yoda administrator
  to see, correct or delete your data.

### Permissions

No site access is granted at install. The extension asks for your Yoda's address when you connect it, and for one
site at a time when you start log capture there. Video asks for tab capture on first use. You can remove any site
on the extension's settings page.

### Contact

About this policy or the extension: open an issue at <https://github.com/tantee/yoda/issues>.
About data in your organisation's Yoda: your organisation's Yoda administrator.

Changes to this policy are recorded in this file's history on GitHub.
