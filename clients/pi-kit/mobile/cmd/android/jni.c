#include <jni.h>
#include <stdlib.h>
#include "_cgo_export.h"

JNIEXPORT jstring JNICALL
Java_ai_soverius_pikit_remote_SimOnePilot_runNative(JNIEnv *env, jclass klass, jstring path, jstring interfaces) {
    const char *dir = (*env)->GetStringUTFChars(env, path, NULL);
    if (!dir) return NULL;
    const char *info = (*env)->GetStringUTFChars(env, interfaces, NULL);
    char *result = info ? RunPilot((char *)dir, (char *)info) : NULL;
    if (info) (*env)->ReleaseStringUTFChars(env, interfaces, info);
    (*env)->ReleaseStringUTFChars(env, path, dir);
    jstring message = result ? (*env)->NewStringUTF(env, result) : NULL;
    free(result);
    return message;
}
