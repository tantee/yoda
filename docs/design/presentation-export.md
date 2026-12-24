# Slides for a meeting: the presentation export

Built in 1.121.0. The owner asked for it on 24 December 2026: take design work, or work that waits for a decision, to a meeting as
a presentation. PowerPoint first. A person starts it when they want it; nothing waits for it.

## สรุปสำหรับเจ้าของงาน

- ปุ่ม **สไลด์ประชุม** อยู่ในพื้นที่ทำงานข้อกำหนด พื้นที่ทำงานการออกแบบ และงานตรวจหรืออนุมัติ เป็นปุ่มรอง ไม่แย่งปุ่มหลัก
- เลือกส่วนที่ต้องการ แล้วได้ไฟล์ PowerPoint ไม่เกิน 15 สไลด์ ข้อความแก้ไขได้ สไลด์แรกบอกว่ามาจากฉบับไหน
  สไลด์สุดท้ายคือเรื่องที่ขอให้ที่ประชุมตัดสินใจ
- ใช้ข้อมูลที่บันทึกไว้เท่านั้น AI เป็นทางเลือกและทำได้แค่ย่อข้อความ ไม่มี AI ก็ทำสไลด์ได้
- คนที่อ่านงานได้เท่านั้นที่ทำได้ ผู้ขอได้เฉพาะสิ่งที่หน้าของตนแสดง ไฟล์แนบและภาพจากระบบจริงไม่ถูกใส่
- ยังไม่ทำ PDF (บันทึกเป็น PDF จาก PowerPoint ได้)

![สไลด์จากงานอนุมัติการออกแบบ](screenshots/presentation-export/design-review-1.png)
![สไลด์จากงานอนุมัติการออกแบบ ต่อ](screenshots/presentation-export/design-review-2.png)

## 1. How a file is made

1. The dialog asks core what the version on screen holds (`GET …/presentation`) and lists the parts that have content.
2. **Make slides** saves an outline: the texts, and which pictures it needs. The outline does not change afterwards, so the file is of
   one version even if the work goes on.
3. The browser draws the pictures and sends them one by one. Core has no browser, and the portal already draws both kinds.
4. The job `presentation-export` shortens texts if asked, places the pictures and writes the file in a worker thread. The dialog
   shows the step it is at, and the reason if it fails: it took too long, the person lost access, or the file could not be made.
5. The file downloads, and can be downloaded again until the window is closed.

A picture that can not be drawn does not stop the file. Its slide gives its name.

## 2. What is reused, and what is new

| Reused | For |
| --- | --- |
| `discussions/deck-pptx.ts`, the PowerPoint builder of meeting topics | The file, colours, font, footer, title bar and diagram shapes. The new slide layouts are in the same file. |
| `utils/documentScreen.ts`, the isolated frame of the SRS | Pictures of mock screens, with no network. It can now paint at a narrower width too. |
| The workspace's Mermaid generators and `cleanDiagramSvg` | Diagrams |
| `documentPages`, `designScreens`, `plainView`, `getTask` | What a person may read |
| The design review of 1.117.41 | Risks, settled answers and open questions |
| The job queue, object storage, `useUpload().downloadPath` | The job, the files and the download |

One thing is not reused: the **agenda deck's data** (`Deck`). The AI writes that deck, it belongs to an agenda item, and people edit it in Yoda.
A presentation is built by code from saved data and edited in PowerPoint.

pptxgenjs writes a paragraph's settings again before every run of text. The format allows them once, and PowerPoint may offer
to repair such a file, so `presentationToPptx` keeps only the first. The agenda deck's file is unchanged.

## 3. Who gets what

- **Staff** get what the workspace or task page shows them. The routes use the same checks as those pages, and the job checks again
  before it writes the file.
- **Requesters** can export only their own review or approval task. The slides are made from the plain view: no rules, entities,
  team questions, internal description, project name or design review.
- **An export belongs to the person who made it.** Nobody else can open it, and its maker can not either after losing access to the work.
- **Attached files are never read**, so a picture of a real system can not get in. Secrets and personal identifiers in texts
  are masked, as they are elsewhere.

## 4. AI

It is off by default. When a person turns it on, one call shortens texts over 120 characters. Core keeps a shorter text only if it is
shorter, keeps every number, adds no number or Latin word, and has the same count of negations. Otherwise the saved text stays.
The slide notes always hold the full text. A project without AI, and sensitive or restricted work, is never sent, which is
checked in the job too. Requesters are not offered AI.

These checks catch added facts, not every change of meaning. That is why the saved text stays in the notes.

## 5. Fitting the slide

- PowerPoint shrinks text only after someone edits the box. Core measures the text with Tahoma's widths and picks the size itself.
  Thai marks take no width. Tahoma is on Windows and Mac and has Thai.
- A diagram stays whole on one slide whenever its text is at least 9 pt there. A flow or state diagram is drawn in both
  directions, a flow also with narrower labels, and the drawing readable in the fewest parts is used. The browser wraps labels
  between Thai words, because Mermaid cuts a word in two.
- When it must be cut, it goes side by side in as few parts as make it readable, on two slides at most. Cuts run between steps,
  through one line only; one through a decision's branches is taken only when the text would be too small otherwise. Each part has
  its number ("Part 2/6"), and both sides of a cut have the same letter ("Continues at A", "Continued from A").
- One mock screen fills a slide. With more than three, two share a slide and are painted 820 px wide, so their text is readable.
- Limits: 15 slides, 4 diagrams, 6 mock screens, 9 lines or rows on a slide. What is left out is named on the slide or in its notes.

![A short flow kept whole, and a long one in marked parts](screenshots/presentation-export/large-requirements-1.png)
![A large requirement](screenshots/presentation-export/large-requirements-2.png)
![Work that is almost empty](screenshots/presentation-export/almost-empty.png)

## 6. A valid file

pptxgenjs writes a paragraph's settings more than once, puts the notes master list in the wrong place, and names types for parts
that are not in the file. PowerPoint may ask to repair such a file, so core corrects all three (`toOfficeRules`), in these slides and in
the slides of a meeting topic. Tests check the same rules (`apps/core/test/office-file.ts`). Files of every kind above were also
checked with Microsoft's Open XML SDK validator 3.3.0 for Office 2010, 2019 and 365, in a throwaway container: no errors. It is not in
CI because it needs .NET. To repeat it, run `OpenXmlValidator` over a saved file.

## 7. Decisions made while building

- **No migration.** An export lives for a day, so its state is in object storage with its files.
- **Decisions come only from saved facts:** the approval that waits, a version nobody agreed yet, proposals to decide, blockers
  of the design review, and open questions that hold up a story.
- **A design review is included** only if it read the version shown or an earlier one.
- **No entity-relation diagram.** The data table says the same in less room.
- **The buttons are plain text buttons** beside the main action. On a phone they come after it.

![The buttons on a computer](screenshots/presentation-export/buttons.png)
![The buttons and the dialog on a phone](screenshots/presentation-export/phone.png)

## 8. Later, if wanted

PDF from Yoda itself (the office image can convert the file), and choosing single diagrams and screens.
