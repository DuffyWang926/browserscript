# Browser scripts

This repository contains the browser automation scripts and related server code from the local `browser` directory.

The nested upstream project `wechatRss/wewe-rss/` is intentionally excluded. Dependencies, local `.env` files, caches, logs, and generated data are also excluded.

## Local configuration

Copy the example files before running code that imports these configs:

```powershell
Copy-Item .\config.example.js .\config.js
Copy-Item .\server\src\config.example.js .\server\src\config.js
```

Set credentials through environment variables or local `.env` files. Never commit populated config files or `.env` files.