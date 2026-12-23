import { I18nService } from './core/services/i18n.service';
import { Component, inject } from '@angular/core';
import { Router, RouterOutlet } from '@angular/router';
import { ElectronBridgeService } from './core/services/electron-bridge.service';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent {
  title = 'DubAI';

  private router = inject(Router);
  private bridge = inject(ElectronBridgeService);

  constructor() {
    inject(I18nService);
    this.bridge.setupChecker().then((status: number) => {
      if (status === 0) {
        if (this.router.url === '/' || this.router.url === '') {
          this.router.navigate(['/home']);
        }
      } else {
        this.router.navigate(['/welcome']);
      }
    }).catch(() => {
      this.router.navigate(['/home']);
    });
  }
}
