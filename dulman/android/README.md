# 둘만 안드로이드 앱 (캡처 차단)

웹 브라우저는 휴대폰의 스크린샷을 막을 수 없어서, **실제로 캡처를 막으려면 이 앱으로 써야 합니다.**
웹 앱을 그대로 띄우는 WebView 앱이고, 안드로이드의 `FLAG_SECURE` 로

- 스크린샷 → 검은 화면만 저장됨
- 화면 녹화·화면 공유(미러링) → 검은 화면
- 최근 앱 목록 미리보기 → 가려짐
- (안드로이드 14 이상) 캡처를 시도하면 대화방의 다른 사람에게 "📸 ○○님이 화면 캡처를 시도했어요" 알림

## 빌드 방법

1. `app/src/main/res/values/strings.xml` 의 `server_url` 을 내 둘만 서버 주소로 바꿉니다. (예: `https://chat.mydomain.com/`)
2. [Android Studio](https://developer.android.com/studio) 에서 이 `android` 폴더를 엽니다.
3. 메뉴 **Build → Build App Bundle(s) / APK(s) → Build APK(s)** → 만들어진 APK를 두 사람 휴대폰에 설치.

- 안드로이드 10 이상, 외부 라이브러리 없음.
- 받은 파일은 `다운로드/Dulman` 폴더에 저장됩니다.
- `allowBackup=false` 라서 암호화 키가 구글 백업으로 나가지 않습니다.
- 실제 배포 때는 서버를 https 로 두고, `AndroidManifest.xml` 의 `usesCleartextTraffic` 을 `false` 로 바꾸세요.

## 아이폰은?

iOS 는 앱이 스크린샷을 **막는 기능 자체를 제공하지 않습니다**(감지만 가능). 아이폰에서는 웹 앱의 보호 기능(캡처 시도 알림, 이름 워터마크, 백그라운드 가림)만 동작합니다.
