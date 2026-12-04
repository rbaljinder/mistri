/**
 * The themed calendar field (@mistriwork/ui's DateField), saying the catalog's
 * words and drawing the kit's calendar icon.
 */
import { useSyncExternalStore } from 'react';
import { DateField as Field, type DateFieldProps, type DateFieldWords } from '@mistriwork/ui/DateField.js';
import { Icon } from './Icon.js';
import { say } from '../copy/forms/components/DateField.js';
import { appWord, messageLanguage, subscribeMessages } from '../messages.js';

/* Read when a field draws, so a catalog worn later is the one said. */
export const dateFieldWords = (): DateFieldWords => ({
  timePattern: appWord('mistri.form.timeHint', say('hhMm')),
  enterDateAndTime: (format) => appWord('mistri.form.enterDateAndTime', say('enterADateAndTime', { format }), { format }),
  enterDate: (format) => appWord('mistri.form.enterDate', say('enterADateInYyyy', { format }), { format }),
  dateAndTimeFormat: (format) => appWord('mistri.form.dateAndTimeFormat', say('dateAndTimeFormat', { format }), { format }),
  dateFormat: (format) => appWord('mistri.form.dateFormat', say('dateFormatIs', { format }), { format }),
  openWithKeys: appWord('mistri.form.dateOpenCalendar', say('altAndDownArrow')),
  chooseDate: (label) =>
    label
      ? appWord('mistri.form.chooseDateFor', say('chooseDateFor', { label }), { label })
      : appWord('mistri.form.chooseDate', say('chooseDate')),
  calendar: (label) =>
    label
      ? appWord('mistri.form.calendarFor', say('calendar', { label }), { label })
      : appWord('mistri.form.chooseDate', say('chooseDate')),
  previousMonth: appWord('mistri.form.previousMonth', say('previousMonth')),
  nextMonth: appWord('mistri.form.nextMonth', say('nextMonth')),
  clear: appWord('mistri.form.clear', say('common.clear')),
  today: appWord('mistri.form.today', say('common.today')),
  time: (label) =>
    label ? appWord('mistri.form.timeFor', say('timeFor', { label }), { label }) : appWord('mistri.form.time', say('time')),
});

/** A date field, or a date and a wall-clock time. No input is parsed as an instant or shifted by a timezone. */
export function DateField(props: Omit<DateFieldProps, 'words' | 'calendarIcon'> & Partial<Pick<DateFieldProps, 'words' | 'calendarIcon'>>) {
  useSyncExternalStore(subscribeMessages, messageLanguage, messageLanguage);
  return (
    <Field
      {...props}
      words={props.words ?? dateFieldWords()}
      calendarIcon={props.calendarIcon ?? <Icon name="calendar-blank" size={18} />}
    />
  );
}
