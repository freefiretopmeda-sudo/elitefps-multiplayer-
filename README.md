# خادم Multiplayer — معركة النخبة

هذا خادم غرف WebSocket محدود للاختبار والتطوير، ويستخدم **protocol=2**. يدعم لاعبين اثنين، `join/pose/name/event/ping`، وحالة الغرفة (`room_state`) التي تشمل اللاعبين والأعداء واللوت.

## التشغيل المحلي

```bash
pnpm server
pnpm test:multiplayer
```

يفتح الخادم على `http://127.0.0.1:8787`، وفحص الصحة على:

```bash
pnpm server:health
```

## البروتوكول

أرسل أولًا `join`، ويمكن إرفاق `world_seed` أو `ready`:

```json
{"type":"join","room":"WAR1","name":"علي","world_seed":42,"ready":true}
```

يرد الخادم برسالتي `welcome` و`room_state`. بعد ذلك يمكن إرسال الوضعية مع `seq` متزايد:

```json
{"type":"pose","x":2,"y":1,"z":-3,"yaw":0.5,"seq":1}
```

الرسائل الجديدة هي `shared_state`، `enemy_spawn`، `enemy_pose`، `enemy_hit`، `enemy_dead`، `loot_spawn`، `loot_claim`، `player_down`، `revive_friend`، و`revive`. الخادم يحتفظ بحالة الأعداء واللوت داخل الغرفة، يفرض عضوية الغرفة، IDs، أرقامًا finite، حدود الساحة، rate limits، revisions/sequences متزايدة، ويجعل `loot_claim` idempotent. الضرر والمسافة والتحول إلى `enemy_dead` تتحقق في الخادم، ولا يصدر `enemy_dead` أكثر من مرة.

إحياء اللاعب يتطلب `player_down` للاعب نفسه مع revision أعلى، ثم `revive_friend` من الصديق خلال 15 ثانية وبـ revision أعلى.

## مرحلة انتقالية مقصودة

التصميم الحالي هو **server events مع client-side deterministic AI/world seed**: الخادم مصدر الحقيقة لحالة الغرفة، صحة الأعداء، الضربات، اللوت والإحياء، لكنه لا يحاكي AI كاملًا أو مسار المقذوفات في الخادم بعد. لذلك فهو مرحلة انتقالية، وليس authoritative shooter كاملًا؛ يمكن لاحقًا نقل simulation وhit validation الأعمق إلى الخادم دون تغيير رسائل الحالة الأساسية.

الخادم محلي ومقيّد بـ `127.0.0.1` عمدًا. لا يمكن لهاتف صديق الاتصال به عبر الإنترنت قبل نشره على استضافة عامة مع WSS وتحديث `public/multiplayer/bootstrap.json`.
