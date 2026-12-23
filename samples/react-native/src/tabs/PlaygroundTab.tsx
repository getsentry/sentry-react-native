import * as React from 'react';
import {
  Button,
  Image,
  ImageBackground,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableWithoutFeedback,
  View,
} from 'react-native';

import { StackNavigationProp } from '@react-navigation/stack';
import * as Sentry from '@sentry/react-native';

import SvgGraphic from '../components/SvgGraphic';
import { TimeToFullDisplay } from '../utils';

const multilineText = `This
is
a
multiline
input
text
`;

interface Props {
  navigation: StackNavigationProp<any, 'PlaygroundScreen'>;
}

const styles = StyleSheet.create({
  space: {
    paddingBottom: 50,
  },
  container: {
    padding: 5,
    flex: 1,
  },
  // RN's SafeAreaView is a no-op on Android, so clear the status bar explicitly
  // to keep the first button tappable (and out from under the status bar).
  scrollContent: {
    paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0,
  },
  separator: {
    marginVertical: 8,
  },
  image: {
    width: 200,
    height: 200,
  },
  backgroundImageContainer: {
    width: 200,
    height: 200,
  },
  textInputStyle: {
    height: 200,
    borderColor: 'gray',
    borderWidth: 1,
  },
  // Neither text nor an image, so only `Sentry.Mask` can mask it. Two colors,
  // so a masked probe (one flat color) can't be mistaken for an unmasked one.
  maskProbe: {
    flexDirection: 'row',
    height: 40,
  },
  maskProbeLeft: {
    flex: 1,
    backgroundColor: '#ff00ff',
  },
  maskProbeRight: {
    flex: 1,
    backgroundColor: '#00ff00',
  },
});

const Separator = () => <View style={styles.separator} />;

export default function getPlaygroundTab() {
  return Sentry.withProfiler(
    (props: Props) => {
      return (
        <SafeAreaView style={styles.container}>
          <TimeToFullDisplay record={true} />
          <KeyboardAvoidingView behavior={'padding'} style={styles.container}>
            <ScrollView contentContainerStyle={styles.scrollContent}>
              <TouchableWithoutFeedback onPress={Keyboard.dismiss}>
                <View style={styles.container}>
                  <Button
                    testID="webview-example-button"
                    title="Webview Example"
                    onPress={() => {
                      props.navigation.navigate('Webview');
                    }}
                  />
                  <Separator />
                  <Button
                    testID="webview-automatic-example-button"
                    title="Webview Automatic Example"
                    onPress={() => {
                      props.navigation.navigate('WebviewAutomatic');
                    }}
                  />
                  <Separator />
                  <Button
                    title="Playground Integration"
                    onPress={() => {
                      props.navigation.navigate('BundledPlayground');
                    }}
                  />
                  <Separator />
                  <Button
                    title="Replay Network Detail (XHR)"
                    onPress={() => {
                      const xhr = new XMLHttpRequest();
                      xhr.open(
                        'GET',
                        'https://api.spaceflightnewsapi.net/v4/articles/?limit=1',
                      );
                      xhr.setRequestHeader('X-My-Header', 'sentry-replay-test');
                      xhr.onload = () =>
                        console.log(
                          'Replay network detail XHR done:',
                          xhr.status,
                        );
                      xhr.onerror = () =>
                        console.log('Replay network detail XHR failed');
                      xhr.send();
                    }}
                  />
                  <Separator />
                  <Text>Replay Controls:</Text>
                  <Button
                    title="Replay: start"
                    onPress={() => {
                      Sentry.getReplay()?.start();
                      console.log(
                        'Replay start(), id:',
                        Sentry.getReplay()?.getReplayId(),
                      );
                    }}
                  />
                  <Separator />
                  <Button
                    title="Replay: startBuffering"
                    onPress={() => {
                      Sentry.getReplay()?.startBuffering();
                      console.log('Replay startBuffering()');
                    }}
                  />
                  <Separator />
                  <Button
                    title="Replay: stop"
                    onPress={async () => {
                      await Sentry.getReplay()?.stop();
                      console.log('Replay stop() completed');
                    }}
                  />
                  <Separator />
                  <Button
                    title="Replay: pause"
                    onPress={() => {
                      Sentry.getReplay()?.pause();
                      console.log('Replay pause()');
                    }}
                  />
                  <Separator />
                  <Button
                    title="Replay: resume"
                    onPress={() => {
                      Sentry.getReplay()?.resume();
                      console.log('Replay resume()');
                    }}
                  />
                  <Separator />
                  <Button
                    title="Replay: pauseTouchTracking"
                    onPress={() => {
                      Sentry.getReplay()?.pauseTouchTracking();
                      console.log('Replay pauseTouchTracking()');
                    }}
                  />
                  <Separator />
                  <Button
                    title="Replay: resumeTouchTracking"
                    onPress={() => {
                      Sentry.getReplay()?.resumeTouchTracking();
                      console.log('Replay resumeTouchTracking()');
                    }}
                  />
                  <Separator />
                  <Button
                    title="Replay: flush"
                    onPress={async () => {
                      await Sentry.getReplay()?.flush();
                      console.log('Replay flush() completed');
                    }}
                  />
                  <Separator />
                  <Text>Custom Mask:</Text>
                  <View>
                    <Sentry.Unmask>
                      <Text>
                        This is unmasked because it's direct child of
                        Sentry.Unmask (can be masked if Sentry.Masked is used
                        higher in the hierarchy)
                      </Text>
                      <Sentry.Mask>
                        <Text>
                          This is masked always because it's a child of a
                          Sentry.Mask
                        </Text>
                        <View style={styles.maskProbe}>
                          <View style={styles.maskProbeLeft} />
                          <View style={styles.maskProbeRight} />
                        </View>
                        <Sentry.Unmask>
                          {/* Sentry.Unmask does not override the Sentry.Mask from above in the hierarchy */}
                          <Text>
                            This is masked always because it's a child of
                            Sentry.Mask
                          </Text>
                        </Sentry.Unmask>
                      </Sentry.Mask>
                    </Sentry.Unmask>
                  </View>
                  <Button
                    testID="capture-masked-exception-button"
                    title="Capture exception with masks"
                    onPress={() => {
                      Sentry.captureException(
                        new Error('Playground: screenshot masking'),
                      );
                    }}
                  />
                  <Text>Text:</Text>
                  <Text>{'This is <Text>'}</Text>
                  <View style={styles.space} />
                  <Text>TextInput:</Text>
                  <TextInput
                    editable
                    multiline
                    numberOfLines={5}
                    defaultValue={multilineText}
                    style={styles.textInputStyle}
                  />
                  <View style={styles.space} />
                  <Text>Image:</Text>
                  <Image
                    source={require('../assets/sentry-announcement.png')}
                    style={styles.image}
                  />
                  <View style={styles.space} />
                  <Text>BackgroundImage:</Text>
                  <View style={styles.container}>
                    <ImageBackground
                      source={require('../assets/sentry-announcement.png')}
                      resizeMode="cover"
                      style={styles.image}>
                      <Text>This text should be over the image.</Text>
                    </ImageBackground>
                  </View>
                  <Text>Pressable:</Text>
                  <Pressable
                    onPress={event => {
                      event.stopPropagation();
                      event.preventDefault();
                      console.log('Pressable pressed');
                    }}>
                    <Text>Press me</Text>
                  </Pressable>
                  <Text>react-native-svg</Text>
                  <SvgGraphic />
                </View>
              </TouchableWithoutFeedback>
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      );
    },
    { name: 'PlaygroundTab' },
  );
}
