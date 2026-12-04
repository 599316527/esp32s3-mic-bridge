import { IconHelp, IconX } from "@tabler/icons-react";
import { Dialog } from "radix-ui";
import { Button } from "./components/ui/button";
import { language, messages } from "./i18n";

export function HelpDrawer() {
  const { replayInput } = messages.home;
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button type="button" variant="ghost" className="min-h-11">
          <IconHelp aria-hidden="true" />{messages.home.help}
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="help-drawer-overlay" />
        <Dialog.Content className="help-drawer" aria-describedby={undefined}>
          <header className="help-drawer-header">
            <Dialog.Title>{messages.home.help}</Dialog.Title>
            <Dialog.Close asChild>
              <Button type="button" variant="ghost" size="icon-lg" aria-label={messages.home.closeHelp}>
                <IconX aria-hidden="true" />
              </Button>
            </Dialog.Close>
          </header>
          <div className="help-drawer-body">
            <section>
              <h3>{messages.home.about}</h3>
              <p>{messages.home.intro}</p>
              <img
                className="connection-illustration"
                src="/illustrations/speaker-phone-clean.webp"
                width="2172"
                height="724"
                alt={messages.home.aboutIllustrationAlt}
              />
            </section>
            <section>
              <h3>{messages.home.useCase}</h3>
              <p>
                {messages.home.replayTesting}{language === "en" && " "}
                {replayInput.before}<strong>{replayInput.emphasis}</strong>{replayInput.after}
              </p>
              <p>{messages.home.computerUse}</p>
              <img
                className="connection-illustration"
                src="/illustrations/speaker-phone-loss.webp"
                width="2172"
                height="724"
                alt={messages.speakerRecordingAlt}
              />
            </section>
            <section>
              <h3>{messages.home.gettingStarted}</h3>
              <ol>
                <li>{messages.home.installFirmware}</li>
                <li>{messages.home.recorderCable}</li>
                <li>{messages.home.connectAndStream}</li>
              </ol>
            </section>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
