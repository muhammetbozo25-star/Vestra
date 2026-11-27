VESTRA v0.5 — GitHub ile yayın paketi

GitHub'a yüklemeden önce wrangler.jsonc içinde iki yeri düzenle:
1. "name": Cloudflare'deki Worker adıyla BİREBİR aynı olmalı (şu an "analiz").
2. "id": "KV_ID_BURAYA" yerine Cloudflare > Storage > KV'deki namespace ID'sini yaz.

Cron saatleri UTC'dir: 06:00 = 09:00 (TR), 15:15 = 18:15 (TR). Hafta sonu da isteniyorsa "1-5" yerine "*" yazın.
Gizli anahtar yok; bu pakete parola/token yazmayın.
