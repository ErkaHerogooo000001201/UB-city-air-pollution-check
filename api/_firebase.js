import { getApps, initializeApp } from 'firebase/app';
import { getFirestore } from 'firebase/firestore';

const firebaseConfig = {
  projectId: 'shaped-flow-4xq1s',
  appId: '1:225556913518:web:c037113390eefe4996f57f',
  apiKey: 'AIzaSyD31AzyJKsnVdkDbxOVGlaSW5QiJFS6wto',
  authDomain: 'shaped-flow-4xq1s.firebaseapp.com',
  firestoreDatabaseId: 'ai-studio-0cf977f1-932f-4b7d-abd8-d7011394a443',
  storageBucket: 'shaped-flow-4xq1s.firebasestorage.app',
  messagingSenderId: '225556913518',
};

const app = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
