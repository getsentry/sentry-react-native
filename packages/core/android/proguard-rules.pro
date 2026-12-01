# RNSentryBeforeDestroyListener reaches these members through reflection, because the SDK compiles
# against the app's React Native version.
-keepclassmembers class * implements com.facebook.react.ReactHost {
    public void addBeforeDestroyListener(kotlin.jvm.functions.Function0);
    public void removeBeforeDestroyListener(kotlin.jvm.functions.Function0);
}
-keepclassmembers class * implements com.facebook.react.ReactApplication {
    public com.facebook.react.ReactHost getReactHost();
}
-keepclassmembers class * extends com.facebook.react.bridge.ReactContext {
    public boolean isBridgeless();
}
-keep interface kotlin.jvm.functions.Function0
-keepclassmembers class kotlin.Unit {
    public static final kotlin.Unit INSTANCE;
}
