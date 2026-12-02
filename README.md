# Browser scripts

This repository contains the browser automation scripts and related server and WeChat RSS source code from the local `browser` directory.

Dependency folders (`node_modules`), local `.env` files, caches, logs, and generated data are excluded.

## Local configuration

Copy the example files before running code that imports these configs:

```powershell
Copy-Item .\config.example.js .\config.js
Copy-Item .\server\src\config.example.js .\server\src\config.js
```

Set credentials through environment variables or local `.env` files. Never commit populated config files or `.env` files.