---
"opentrail": minor
---

The CLI refuses an option its command doesn't have. Before, it ignored it, so `opentrail erase user_1 --dry-run --yes` erased the person for good. The error lists the options the command takes.
