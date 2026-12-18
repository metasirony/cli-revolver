# Настройка Camoufox, CLIProxyAPI и Revolver

Этот документ предназначен для передачи AI-агенту или самостоятельной настройки с нуля. По нему агент может установить изолированные профили браузера Camoufox для подписок Codex, развернуть CLIProxyAPI и Revolver, подключить аккаунты и проверить работу.

## Ссылки

- Camoufox (документация): https://camoufox.com
- Camoufox (исходный код): https://github.com/daijro/camoufox
- cli-revolver (установщик и роутер): https://github.com/metasirony/cli-revolver
- CLIProxyAPI (upstream): https://github.com/router-for-me/CLIProxyAPI

## Как устроена связка

Система состоит из трех независимых частей:

1. **Camoufox** держит отдельный постоянный профиль браузера для каждой подписки. У каждого аккаунта своя папка данных, свои cookies, часовой пояс, локаль и при необходимости свой прокси. Это исключает конфликты сессий при входе в несколько аккаунтов ChatGPT и упрощает повторную авторизацию.
2. **CLIProxyAPI** работает локально на `http://127.0.0.1:8317`. Он хранит OAuth-токены подписок в `~/.cli-proxy-api` и проксирует запросы к моделям. CLIProxyAPI работает полностью сам по себе, без Revolver.
3. **Revolver** работает локально на `http://127.0.0.1:18317` как необязательный слой поверх CLIProxyAPI. Он проверяет 5-часовые и недельные квоты каждой подписки через локальный management API CLIProxyAPI и сам выбирает свободную подписку для каждого запроса.

Вы можете ходить в Revolver (автоматическая ротация, модель без префикса), напрямую в CLIProxyAPI (ручной выбор подписки через префикс модели) или использовать оба режима одновременно.

## Требования

- Python 3.11 или новее.
- Node.js 22 или новее.
- Активные платные подписки Codex (`plus`, `team`, `business`, `pro` или `prolite`).
- При использовании прокси для аккаунтов: адрес HTTP или SOCKS5 прокси.

## Шаг 1. Установить Camoufox и создать профили

Создайте отдельное виртуальное окружение Python, установите Camoufox с поддержкой GeoIP и скачайте браузер:

```sh
python3 -m venv ~/.local/share/camoufox-venv
~/.local/share/camoufox-venv/bin/pip install -U "camoufox[geoip]"
~/.local/share/camoufox-venv/bin/python -m camoufox fetch
```

Заводите по одной отдельной постоянной папке профиля на каждый аккаунт, например `~/.local/share/camoufox-profiles/acc-00`, `acc-01`, `acc-02`. Не открывайте два разных аккаунта ChatGPT в одном профиле.

Минимальный скрипт запуска постоянного профиля (агент может сохранить его, например, как `open-profile.py` и адаптировать под систему пользователя):

```python
import argparse
from pathlib import Path
from camoufox.sync_api import Camoufox

parser = argparse.ArgumentParser()
parser.add_argument("profile_dir", type=Path)
parser.add_argument("--url", default="https://chatgpt.com/")
parser.add_argument("--proxy", help="Например: socks5://user:pass@host:port или http://host:port")
args = parser.parse_args()

args.profile_dir.mkdir(parents=True, exist_ok=True)

kwargs = {
    "user_data_dir": str(args.profile_dir),
    "persistent_context": True,
    "block_webrtc": True,
    "headless": False,
}

if args.proxy:
    kwargs["proxy"] = {
        "server": args.proxy,
        "bypass": "localhost,127.0.0.1,[::1]",
    }
    kwargs["geoip"] = True

with Camoufox(**kwargs) as context:
    page = context.pages[0] if context.pages else context.new_page()
    page.goto(args.url, wait_until="domcontentloaded", timeout=60000)
    input("Нажмите Enter, чтобы закрыть браузер...")
```

Обязательный момент для прокси: параметр `bypass` должен содержать `localhost,127.0.0.1,[::1]`. Без него локальный OAuth callback на `http://localhost:1455/auth/callback` и локальная панель CLIProxyAPI на `http://127.0.0.1:8317` пойдут через удаленный прокси и не откроются.

Проверка профиля перед входом в аккаунт: откройте в этом профиле `https://www.cloudflare.com/cdn-cgi/trace` и убедитесь, что поля `ip` и `loc` соответствуют ожидаемому прокси или сети.

Критерий готовности шага 1: для каждого аккаунта создана отдельная папка профиля, окно Camoufox открывается с сохранением сессии между перезапусками, а `cdn-cgi/trace` показывает нужный IP.

## Шаг 2. Установить и запустить cli-revolver

Клонируйте репозиторий и выполните установку:

```sh
git clone https://github.com/metasirony/cli-revolver.git
cd cli-revolver
python3 cli-revolver.py install
```

Установщик скачает релизный бинарник CLIProxyAPI под текущую ОС и архитектуру (Linux, macOS, Windows, amd64 и arm64), проверит SHA-256 по `release.json`, создаст каталог токенов `~/.cli-proxy-api` и сгенерирует локальный конфиг со случайными ключами (`api-key` и `management-key`). На Linux и macOS конфиг создается в `~/.config/cli-proxy/config.yaml`, на Windows в `%APPDATA%\cli-proxy\config.yaml`.

Запуск обоих сервисов вместе в одном терминале (Linux, macOS, Windows):

```sh
python3 cli-revolver.py start
```

Автозапуск на Linux через `systemd --user`:

```sh
python3 cli-revolver.py install --systemd
```

Если нужен только CLIProxyAPI без Revolver (Linux и macOS):

```sh
~/.local/bin/cli-proxy-api -config ~/.config/cli-proxy/config.yaml
```

Проверка работы сервисов:

```sh
python3 cli-revolver.py status
```

Критерий готовности шага 2: команда `python3 cli-revolver.py status` показывает `OK` для CLIProxyAPI и Revolver.

## Шаг 3. Подключить подписки Codex через Camoufox

Повторите эти действия для каждой подписки:

1. Откройте профиль Camoufox нужного аккаунта и войдите в ChatGPT на `https://chatgpt.com/`. Убедитесь, что активен платный план.
2. В этом же окне Camoufox откройте панель управления CLIProxyAPI `http://127.0.0.1:8317/management.html` и войдите с ключом из файла `management-key` в каталоге конфига CLIProxyAPI.
3. Запустите OAuth-вход Codex в CLIProxyAPI и завершите авторизацию в этом же профиле Camoufox. После подтверждения браузер перейдет на `http://localhost:1455/auth/callback`, и CLIProxyAPI сохранит токен в `~/.cli-proxy-api`.
4. Назначьте этому аккаунту в CLIProxyAPI уникальный числовой префикс из двух или более цифр, например `00` для первого аккаунта, `01` для второго, `02` для третьего.

Почему важен числовой префикс: Revolver выбирает только модели, имена которых соответствуют шаблону `/^(?:c|\d{2,})\/gpt-/` в `src/hub.mjs`. Аккаунты с другими префиксами Revolver пропускает, а дублирующиеся префиксы вызывают ошибку. При работе с CLIProxyAPI напрямую без Revolver можно использовать любые префиксы.

Новые подписки с корректными префиксами подхватываются Revolver автоматически на следующем запросе, перезапуск не нужен.

Критерий готовности шага 3: команда `python3 cli-revolver.py status` выводит все добавленные префиксы (`00`, `01`, ...) со статусом `available` и ненулевым числом моделей.

## Шаг 4. Подключить клиент

Через Revolver для автоматической ротации подписок:

- Base URL: `http://127.0.0.1:18317/v1`
- API Key: значение из файла `api-key` в каталоге конфига CLIProxyAPI
- Имя модели: без префикса, например `gpt-5.3-codex`

Напрямую через CLIProxyAPI для ручного выбора подписки:

- Base URL: `http://127.0.0.1:8317/v1`
- API Key: тот же ключ из файла `api-key`
- Имя модели: с префиксом, например `00/gpt-5.3-codex`

Ограничения Revolver, которые агент должен учитывать при настройке клиента:

- Поддерживаются только HTTP и SSE запросы на `POST /v1/responses`, `POST /v1/responses/compact` и `GET /health`. Запросы на `/v1/chat/completions`, `/v1/models` и WebSocket возвращают `404`.
- Имя модели должно начинаться с `gpt-`.
- Сессия закрепляется за выбранной подпиской на 30 минут неактивности.
- При исчерпании квоты до начала вывода ответа Revolver повторяет запрос на следующей свободной подписке. Если вывод уже начался, переключение происходит на следующем запросе.

Критерий готовности шага 4: тестовый запрос к `http://127.0.0.1:18317/v1/responses` с ключом из `api-key` возвращает ответ модели без указания префикса.

## Памятка для агента

- Не сохраняйте ключи (`api-key`, `management-key`), пароли, прокси с логином и паролем, cookies и список почт пользователя в git и логи.
- Не запускайте одновременно два экземпляра Camoufox с одной и той же папкой `user_data_dir`.
- Если пользователю нужны нестандартные порты или пути к конфигу, смотрите переменные окружения в `src/config.mjs` и флаги в `cli-revolver.py`.
