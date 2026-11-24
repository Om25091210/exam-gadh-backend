# Notes pipeline: Word file -> app

Write notes in Word with these styles and they import automatically (no manual layout work):

| In Word | In the app |
|---|---|
| **Heading 1** `Part-3: Title` | a **Subject** (card on the Notes home) |
| **Heading 1** `Chapter 15: Title` | a **Topic** (one reader screen) |
| **Heading 2** | a **subtopic** - a line in the clickable index at the top of the topic |
| Heading 3 / Heading 4 (or a short all-bold line) | sub-headings |
| Bullet lists (2 levels) | bullets |
| Red text / blue text | key term / highlighted note |
| Table with a header row | table |
| 1-cell table | highlighted box ("exam fact", "what you will learn") |
| Pictures | optimised and shown in place |

## Steps
```
python3 tools/notes/docx_to_notes.py notes.docx out/ --prefix CGM          # needs lxml + Pillow; writes out/notes.json + out/images/
python3 tools/notes/upload_images.py out/ <MEDIA_BUCKET>                    # needs boto3 + AWS credentials; private bucket
aws s3 cp out/notes.json s3://<MEDIA_BUCKET>/notes/import/notes.json
# on the server, inside the api image (same pattern as deploy/create-admin.js):
node import-notes.js --s3 s3://<MEDIA_BUCKET>/notes/import/notes.json --publish
```
Use a different `--prefix` per document (ids are `<prefix>-c<n>`); re-running with the same prefix updates in place.
For a Hindi document add `--lang hi` to the converter and the importer reads it from the file; Hindi text is stored next to the English one.
Imported topics are `paid`: free students read the first `notes.freeSections` (default 4) subtopics, then see the premium banner. Change it in admin settings.
