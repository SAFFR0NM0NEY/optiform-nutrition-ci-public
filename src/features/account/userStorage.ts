const UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export type UserStorageArea =
  | 'onboarding-profile'
  | 'active-workout'
  | 'workout-templates'
  | 'my-exercises'
  | 'recent-exercises'
  | 'completed-workouts'
  | 'custom-exercises'
  | 'exercise-setup-presets'
  | 'nutrition-profile'
  | 'nutrition-tracking-draft'
  | 'meal-save'
  | 'water-save'
  | 'nutrition-food-cache'
  | 'nutrition-food-disclosure'
  | 'programs'
  | 'program-builder'
  | 'programme-start'
  | 'motivation'
  | 'wellness-habit-logs'
  | 'wellness-recovery'
  | 'wellness-sickness'
  | 'policy-consents'
  | 'notifications'
  | 'notification-preferences'
  | 'notification-watermarks'
  | 'notification-preference-pending'
  | 'notification-delivery-controls'
  | 'notification-delivery-controls-pending'
  | 'web-push'
  | 'localization-preferences'
  | 'theme-preferences';
export function userStorageKey(uid: string, area: UserStorageArea) {
  if (!UID_PATTERN.test(uid)) throw new Error('Invalid authenticated user namespace.');
  return `optiform:user:${uid}:${area}:v1`;
}
