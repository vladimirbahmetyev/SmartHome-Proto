// Собирает помощник для подсветки ASUS компилятором, который есть в любой Windows.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const csc = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
fs.mkdirSync('build/Release', {recursive: true});
execFileSync(csc, ['/nologo', '/optimize', '/codepage:65001', '/target:winexe', '/platform:x64',
    '/out:build\\Release\\asus-light.exe', 'native\\asus-light.cs'], {stdio: 'inherit'});
