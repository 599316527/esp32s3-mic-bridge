import { IconChevronDown } from "@tabler/icons-react";
import { Accordion } from "radix-ui";
import { language, messages } from "./i18n";

export function HelpAccordion() {
  const { replayInput } = messages.home;
  return (
    <Accordion.Root type="multiple" className="help-accordion">
      <Accordion.Item value="about" className="help-accordion-item">
        <Accordion.Header>
          <Accordion.Trigger className="help-accordion-trigger">
            {messages.home.about}<IconChevronDown aria-hidden="true" />
          </Accordion.Trigger>
        </Accordion.Header>
        <Accordion.Content className="help-accordion-content">
          <p>{messages.home.intro}</p>
          <img className="connection-illustration" src="/illustrations/speaker-phone-clean.webp"
            width="2172" height="724" alt={messages.home.aboutIllustrationAlt} />
        </Accordion.Content>
      </Accordion.Item>
      <Accordion.Item value="use-case" className="help-accordion-item">
        <Accordion.Header>
          <Accordion.Trigger className="help-accordion-trigger">
            {messages.home.useCase}<IconChevronDown aria-hidden="true" />
          </Accordion.Trigger>
        </Accordion.Header>
        <Accordion.Content className="help-accordion-content">
          <p>
            {messages.home.replayTesting}{language === "en" && " "}
            {replayInput.before}<strong>{replayInput.emphasis}</strong>{replayInput.after}
          </p>
          <p>{messages.home.computerUse}</p>
          <img className="connection-illustration" src="/illustrations/speaker-phone-loss.webp"
            width="2172" height="724" alt={messages.speakerRecordingAlt} />
        </Accordion.Content>
      </Accordion.Item>
      <Accordion.Item value="getting-started" className="help-accordion-item">
        <Accordion.Header>
          <Accordion.Trigger className="help-accordion-trigger">
            {messages.home.gettingStarted}<IconChevronDown aria-hidden="true" />
          </Accordion.Trigger>
        </Accordion.Header>
        <Accordion.Content className="help-accordion-content">
          <ol>
            <li>{messages.home.installFirmware}</li>
            <li>{messages.home.recorderCable}</li>
            <li>{messages.home.connectAndStream}</li>
          </ol>
        </Accordion.Content>
      </Accordion.Item>
    </Accordion.Root>
  );
}
