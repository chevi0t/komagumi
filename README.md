# Komagumi デモ

物語テキストから、吹き出し・コマ・画像が画面に現れて動く演出を自動で組み立てる仕組み「Komagumi」で作った、ノベル形式の短編デモです。

- 真鍮の針が止まるとき（サスペンス）
- 屋上のフェンス越し、君の嘘（学園）

**▶ 遊ぶ: https://chevi0t.github.io/komagumi/**

クリックか Space で進みます。オート、早送り、バックログ、セーブ・ロード、選択肢による分岐があります。PC のブラウザ推奨。

## 中身

- `demos/novel.html` … 再生画面
- `demos/balloons.html` … 共通の吹き出しの形の一覧（https://chevi0t.github.io/komagumi/demos/balloons.html）
- `runtime/komagumi-runtime.js` … 再生部品
- `projects/<作品>/compiled/main.json` … 演出データ
- `projects/<作品>/img/` … 画像

制作用のツールは含みません。

## 素材と権利

- 物語・演出データ・コードはこのプロジェクトのオリジナルです。
- 画像は画像生成 AI で作成しました。第三者のイラスト・フォント・音声は含みません。

Copyright (c) 2026 Komagumi project. All rights reserved.
閲覧・試遊用に公開しています。複製、改変、再配布、商用利用は許可していません。
