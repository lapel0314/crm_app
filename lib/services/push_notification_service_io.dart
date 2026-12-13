import 'dart:async';
import 'dart:io' show Platform;

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

/// 백그라운드/종료 상태에서 푸시를 받았을 때 실행되는 핸들러.
/// 제목·본문이 포함된 메시지는 안드로이드가 자동으로 표시하므로
/// 여기서는 Firebase 초기화만 해둔다.
@pragma('vm:entry-point')
Future<void> firebaseMessagingBackgroundHandler(RemoteMessage message) async {
  await Firebase.initializeApp();
}

/// 안드로이드 전용 푸시 알림 서비스.
///
/// - Firebase(FCM)로 매일 아침 유지기간 보고 푸시를 받는다.
/// - 로그인한 계정에 기기 토큰을 묶어 Supabase `push_device_tokens`에 등록한다.
/// - 안드로이드가 아니거나 Firebase 설정 파일(google-services.json)이
///   없으면 조용히 비활성화되고 앱 동작에는 영향을 주지 않는다.
class PushNotificationService {
  PushNotificationService._();

  static final PushNotificationService instance = PushNotificationService._();

  static const String channelId = 'morning_report';
  static const String channelName = '아침 보고';
  static const String channelDescription = '매일 아침 유지기간 보고 알림';

  final FlutterLocalNotificationsPlugin _localNotifications =
      FlutterLocalNotificationsPlugin();

  bool _initialized = false;
  StreamSubscription<AuthState>? _authSubscription;
  StreamSubscription<String>? _tokenSubscription;
  String? _currentToken;

  Future<void> initialize() async {
    if (_initialized) return;
    _initialized = true;
    if (!Platform.isAndroid) return;

    try {
      await Firebase.initializeApp();
    } catch (e) {
      // google-services.json이 아직 없으면 여기로 온다. 앱은 정상 동작해야 한다.
      debugPrint('push: Firebase 초기화 실패, 푸시 비활성화: $e');
      return;
    }

    try {
      FirebaseMessaging.onBackgroundMessage(
        firebaseMessagingBackgroundHandler,
      );
      await _setupLocalNotifications();

      final messaging = FirebaseMessaging.instance;
      await messaging.requestPermission(alert: true, badge: true, sound: true);

      FirebaseMessaging.onMessage.listen(_showForegroundNotification);
      FirebaseMessaging.onMessageOpenedApp.listen(_handleOpenedMessage);
      final initialMessage = await messaging.getInitialMessage();
      if (initialMessage != null) _handleOpenedMessage(initialMessage);

      _currentToken = await messaging.getToken();
      _tokenSubscription = messaging.onTokenRefresh.listen((token) {
        _currentToken = token;
        unawaited(_registerToken(token));
      });

      final supabase = Supabase.instance.client;
      _authSubscription = supabase.auth.onAuthStateChange.listen((data) {
        if (data.event == AuthChangeEvent.signedIn ||
            data.event == AuthChangeEvent.initialSession) {
          final token = _currentToken;
          if (token != null) unawaited(_registerToken(token));
        }
      });

      final token = _currentToken;
      if (token != null && supabase.auth.currentUser != null) {
        await _registerToken(token);
      }
    } catch (e) {
      debugPrint('push: 초기화 중 오류, 푸시 비활성화: $e');
    }
  }

  Future<void> _setupLocalNotifications() async {
    const androidSettings = AndroidInitializationSettings(
      '@mipmap/ic_launcher',
    );
    await _localNotifications.initialize(
      const InitializationSettings(android: androidSettings),
    );
    final androidPlugin = _localNotifications
        .resolvePlatformSpecificImplementation<
          AndroidFlutterLocalNotificationsPlugin
        >();
    await androidPlugin?.createNotificationChannel(
      const AndroidNotificationChannel(
        channelId,
        channelName,
        description: channelDescription,
        importance: Importance.high,
      ),
    );
  }

  /// 로그인한 계정에 이 기기의 토큰을 등록한다.
  /// 로그아웃해도 행은 지우지 않는다. 같은 폰을 다른 직원이 이어 써도
  /// 아침 보고는 계속 받아야 하고, 퇴사자 기기는 대시보드에서 행을 지우면 된다.
  Future<void> _registerToken(String token) async {
    final supabase = Supabase.instance.client;
    final user = supabase.auth.currentUser;
    if (user == null) return;

    try {
      String? role;
      String? store;
      try {
        final profile = await supabase
            .from('profiles')
            .select('role, store')
            .eq('id', user.id)
            .maybeSingle();
        role = profile?['role']?.toString();
        store = profile?['store']?.toString();
      } catch (_) {
        // 프로필 조회에 실패해도 토큰 등록은 진행한다.
      }

      final packageInfo = await PackageInfo.fromPlatform();
      await supabase.from('push_device_tokens').upsert({
        'user_id': user.id,
        'token': token,
        'platform': 'android',
        'role': role,
        'store': store,
        'app_version': '${packageInfo.version}+${packageInfo.buildNumber}',
        'updated_at': DateTime.now().toUtc().toIso8601String(),
      }, onConflict: 'token');
    } catch (e) {
      debugPrint('push: 토큰 등록 실패: $e');
    }
  }

  /// 앱이 켜져 있을 때 온 푸시는 안드로이드가 자동으로 띄우지 않으므로
  /// 로컬 알림으로 직접 표시한다.
  Future<void> _showForegroundNotification(RemoteMessage message) async {
    final notification = message.notification;
    if (notification == null) return;
    final body = notification.body ?? '';
    await _localNotifications.show(
      DateTime.now().millisecondsSinceEpoch.remainder(100000),
      notification.title,
      body,
      NotificationDetails(
        android: AndroidNotificationDetails(
          channelId,
          channelName,
          channelDescription: channelDescription,
          importance: Importance.high,
          priority: Priority.high,
          // 본문에 고객 목록 전체가 들어가므로 펼치면 다 보이게 한다.
          styleInformation: BigTextStyleInformation(
            body,
            contentTitle: notification.title,
          ),
        ),
      ),
      payload: message.data['type']?.toString(),
    );
  }

  void _handleOpenedMessage(RemoteMessage message) {
    // 지금은 앱이 열리는 것까지만 한다.
    // 추후 대시보드의 오늘 알림 화면으로 바로 이동시키는 연결 지점이다.
    debugPrint('push: 알림 탭으로 앱 열림 type=${message.data['type']}');
  }
}
