/// 웹용 빈 구현. 푸시 알림은 안드로이드에서만 동작한다.
class PushNotificationService {
  PushNotificationService._();

  static final PushNotificationService instance = PushNotificationService._();

  Future<void> initialize() async {}
}
