# Translation guide

The rules every translation of the Creator Hub follows. `pnpm run translate` sends this file with each request, so a change here applies to the next texts it translates.

The Creator Hub is a desktop app where people build 3D scenes for Decentraland, a virtual world, and publish them. The scene editor inside it is a 3D editor like Unity or Blender. Its readers are creators, many without a technical background.

## Rules

- Say what the English says: add nothing, drop nothing, and keep warnings, amounts, limits and legal or privacy statements exact.
- Write what a native speaker expects in a desktop app, not a word-for-word copy. Use one word for one thing throughout.
- Labels, tabs, buttons and menu items must stay about as short as the English. The key tells what a text is: `navbar.menu.*` are tabs in a crowded top bar, so keep each to one short word.
- Use sentence case where the language has it, even where the English capitalizes each word.
- Messages use ICU syntax. Keep placeholder names (`{count}`), tags (`<b>…</b>`, `<br></br>`) and line breaks as they are, and translate the text inside `plural` and `select` branches. Use the plural branches the language needs, always with `other`. An apostrophe right before `{`, `}` or `<` escapes it, so avoid that.
- A text of the scene editor has no key: `shownIn` names the source file that shows it. Many are labels of narrow fields and buttons, so keep them short.
- Some editor texts are parts of a sentence, such as `{action} {clause}`. Put the placeholders in the order the language needs.
- `Weight##thickness of a border` is the text `Weight`; what follows `##` says which meaning it has. Leave `##` and the rest out of the translation.
- Keep file names, paths, commands, keyboard keys, URLs and code as they are.

## Terms

Keep in English in every language: Decentraland, Creator Hub, Creator Fund, LAND, NAME, MANA, USDC, Estate, SDK, MCP, ENS, DAO, Discord, and other product and company names.

| English | es | zh | pt | de | ja | ko | fr | it |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| scene | escena | 场景 | cena | Szene | シーン | 씬 | scène | scena |
| World | Mundo | 世界 | Mundo | Welt | ワールド | 월드 | Monde | Mondo |
| parcel | parcela | 地块 | parcela | Parzelle | 区画 | 파셀 | parcelle | parcella |
| Genesis City | Genesis City | 创世城 | Genesis City | Genesis City | Genesis City | Genesis City | Genesis City | Genesis City |
| Smart Item | Smart Item | 智能物件 | Smart Item | Smart Item | スマートアイテム | 스마트 아이템 | Smart Item | Smart Item |
| wearable | wearable | 可穿戴设备 | wearable | Wearable | ウェアラブル | 웨어러블 | wearable | wearable |
| emote | emote | 表情动作 | emote | Emote | エモート | 이모트 | emote | emote |
| wallet | billetera | 钱包 | carteira | Wallet | ウォレット | 지갑 | portefeuille | wallet |
| publish | publicar | 发布 | publicar | veröffentlichen | 公開 | 게시 | publier | pubblicare |
| entity | entidad | 实体 | entidade | Entität | エンティティ | 엔티티 | entité | entità |
| component | componente | 组件 | componente | Komponente | コンポーネント | 컴포넌트 | composant | componente |
| asset | recurso | 素材 | recurso | Asset | アセット | 에셋 | ressource | risorsa |
| asset pack | paquete de recursos | 素材包 | pacote de recursos | Asset-Paket | アセットパック | 에셋 팩 | pack de ressources | pacchetto di risorse |
| level (a reusable group of entities) | nivel | 关卡 | nível | Level | レベル | 레벨 | niveau | livello |
| layer (terrain, collision) | capa | 图层 | camada | Ebene | レイヤー | 레이어 | calque | livello |
| collider | colisionador | 碰撞体 | colisor | Collider | コライダー | 콜라이더 | collisionneur | collider |
| mesh | malla | 网格 | malha | Mesh | メッシュ | 메시 | maillage | mesh |
| texture | textura | 纹理 | textura | Textur | テクスチャ | 텍스처 | texture | texture |
| gizmo | gizmo | 操控器 | gizmo | Gizmo | ギズモ | 기즈모 | gizmo | gizmo |
| spawn point | punto de aparición | 出生点 | ponto de surgimento | Startpunkt | スポーン地点 | 스폰 지점 | point d’apparition | punto di spawn |
| template | plantilla | 模板 | modelo | Vorlage | テンプレート | 템플릿 | modèle | modello |

Keep in English the names of the SDK's components, which the documentation and the code use too: Transform, GLTF, Material, Mesh Renderer, Mesh Collider, Animator, Tween, Billboard, Text Shape, Nft Shape, Avatar Shape, Avatar Attach, Avatar Modifier Area, Camera Modifier Area, Input Modifier, Light Source, Particle System, Virtual Camera, Audio Source, Audio Stream, Video Player, Pointer Events, Script. Keep also GLB, URN, NFT, GUI, HUD, MobileHUD, FPS, UV, PBR and the names of files and easing functions such as `Ease in Quad`. Translate the names of triggers, actions and fields (`On Click`, `Play Sound`, `Alpha Test`).

## Languages

- es: Spanish for readers in any country. Informal "tú", no voseo.
- zh: Simplified Chinese as used in mainland China, never Traditional characters. Address the reader as 你.
- pt: Brazilian Portuguese. Address the reader as "você".
- de: Informal "du". Watch the length of compounds in buttons and tabs.
- ja: Polite です／ます in sentences; noun phrases for labels and buttons.
- ko: Polite 하세요／합니다 in sentences; noun phrases for labels and buttons.
- fr: French for readers in any country. Address the reader as "vous". Use the typographic apostrophe (’), which ICU does not read as an escape, and a non-breaking space before : ; ? !
- it: Informal "tu". Use the typographic apostrophe (’), as in French.
