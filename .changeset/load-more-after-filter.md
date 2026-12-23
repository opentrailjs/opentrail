---
"opentrail": patch
---

"Load more" works again after the filters change while a page is loading. The button in `ActivityFeed` and `LogExplorer`, and `loadingMore` from `useActivity`, stayed on "loading" until the page was reloaded. A page that was still loading when a refresh started the list again is dropped instead of leaving a gap in the list, and an event that committed late takes its place by time instead of going on top.
